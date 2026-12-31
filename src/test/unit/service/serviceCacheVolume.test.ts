import { expect } from 'chai'
import sinon from 'sinon'
import { C2DEngineDocker } from '../../../components/c2d/compute_engine_docker.js'
import {
  ServiceJob,
  ServiceStatusNumber,
  SERVICE_CACHE_PATH
} from '../../../@types/C2D/ServiceOnDemand.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'
import { OceanNode } from '../../../OceanNode.js'

const CACHE_NAME = 'ocean-svc-cache-svc-1'

function makeEngine(overrides: any = {}): any {
  const engine: any = Object.create(C2DEngineDocker.prototype)
  engine.envs = []
  engine.getC2DConfig = () => ({ hash: 'node-hash' })
  Object.assign(engine, overrides)
  return engine
}

function makeJob(overrides: Partial<ServiceJob> = {}): ServiceJob {
  return {
    serviceId: 'svc-1',
    environment: 'env-1',
    containerImage: 'my/image:tag',
    owner: 'owner',
    status: ServiceStatusNumber.Running,
    ...overrides
  } as ServiceJob
}

function notFound(): any {
  const e: any = new Error('no such volume')
  e.statusCode = 404
  return e
}

// A volume inspect result carrying THIS node's labels (serviceId + node-instance = 'node-hash'),
// i.e. one the node-scoped sweep can reclaim. ensureServiceCacheVolume only mounts such a volume.
function ownLabeledVolume(): any {
  return {
    Name: CACHE_NAME,
    Labels: { 'ocean-service': 'svc-1', 'ocean-node-instance': 'node-hash' }
  }
}

// The unit suite shares one process, so a prior test may have created the OceanNode singleton.
// That would make serviceCacheNodeId() return a real peerId instead of the C2D cluster hash,
// breaking the cases that assert the node id / node-instance label is 'node-hash'. Force the
// singleton absent so the documented cluster-hash fallback is used deterministically regardless
// of suite ordering. Scoped (not a root-level hook) so it never leaks into other test files.
function stubOceanNodeAbsent() {
  sinon.stub(OceanNode, 'getInstance').returns(undefined as any)
}

describe('service cache: naming, enabling, mount', () => {
  beforeEach(stubOceanNodeAbsent)
  afterEach(() => sinon.restore())

  it('volume name uses the ocean-svc-cache- prefix', () => {
    expect(makeEngine().serviceCacheVolumeName('abc')).to.equal('ocean-svc-cache-abc')
  })

  it('enabled for undefined/true features, disabled only on explicit false', () => {
    const engine = makeEngine()
    expect(engine.serviceCacheEnabled(undefined)).to.equal(true)
    expect(engine.serviceCacheEnabled({ features: {} })).to.equal(true)
    expect(engine.serviceCacheEnabled({ features: { serviceCache: true } })).to.equal(
      true
    )
    expect(engine.serviceCacheEnabled({ features: { serviceCache: false } })).to.equal(
      false
    )
  })

  it('mounts the cache RW at SERVICE_CACHE_PATH when enabled; [] when opted out', () => {
    const engine = makeEngine()
    const job = makeJob()
    expect(engine.serviceCacheMount(job, { features: {} })).to.deep.equal([
      {
        Type: 'volume',
        Source: CACHE_NAME,
        Target: SERVICE_CACHE_PATH,
        ReadOnly: false
      }
    ])
    expect(
      engine.serviceCacheMount(job, { features: { serviceCache: false } })
    ).to.deep.equal([])
  })

  it('node id falls back to the C2D cluster hash when OceanNode is unavailable', () => {
    expect(makeEngine().serviceCacheNodeId()).to.equal('node-hash')
  })
})

describe('ensureServiceCacheVolume', () => {
  beforeEach(stubOceanNodeAbsent)
  afterEach(() => sinon.restore())

  it('does nothing when the env opted out', async () => {
    const engine = makeEngine({ docker: { getVolume: sinon.stub() } })
    const create = sinon.stub(engine, 'createDockerVolume')
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    await engine.ensureServiceCacheVolume(makeJob(), {
      features: { serviceCache: false }
    })
    expect(engine.docker.getVolume.called).to.equal(false)
    expect(create.called).to.equal(false)
    expect(chmod.called).to.equal(false)
  })

  it('first start: creates a volume labeled with service id AND node id, then chmods', async () => {
    // 404 ⇒ create; then the post-create re-inspect returns our labeled volume.
    const inspect = sinon.stub()
    inspect.onFirstCall().rejects(notFound())
    inspect.resolves(ownLabeledVolume())
    const engine = makeEngine({
      docker: { getVolume: sinon.stub().returns({ inspect }) }
    })
    const create = sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: true, quotaApplied: false })
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    const res = await engine.ensureServiceCacheVolume(makeJob(), { features: {} })
    expect(create.firstCall.args[0]).to.deep.equal({
      Name: CACHE_NAME,
      Labels: { 'ocean-service': 'svc-1', 'ocean-node-instance': 'node-hash' }
    })
    expect(chmod.calledOnceWith(sinon.match.any, CACHE_NAME)).to.equal(true)
    expect(res.ready).to.equal(true) // labeled volume exists ⇒ caller may mount it
  })

  it('re-chmods on EVERY start even when the volume already exists (retries a failed chmod)', async () => {
    const engine = makeEngine({
      docker: {
        getVolume: sinon
          .stub()
          .returns({ inspect: sinon.stub().resolves(ownLabeledVolume()) })
      }
    })
    const create = sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: true, quotaApplied: false })
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    await engine.ensureServiceCacheVolume(makeJob(), { features: {} })
    expect(create.called).to.equal(false) // not re-created
    expect(chmod.calledOnce).to.equal(true) // but chmod still runs
  })

  it("an existing volume WITHOUT this node's labels is NOT mounted (unsweepable orphan)", async () => {
    const engine = makeEngine({
      docker: {
        // exists, but unlabeled (e.g. auto-created by older code) ⇒ sweep can't reclaim it
        getVolume: sinon.stub().returns({ inspect: sinon.stub().resolves({ Name: 'x' }) })
      }
    })
    const create = sinon.stub(engine, 'createDockerVolume')
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    sinon.stub(CORE_LOGGER, 'warn')
    const res = await engine.ensureServiceCacheVolume(makeJob(), { features: {} })
    expect(create.called).to.equal(false)
    expect(chmod.called).to.equal(false)
    expect(res.ready).to.equal(false)
  })

  it('an existing volume labeled for ANOTHER node is NOT mounted', async () => {
    const engine = makeEngine({
      docker: {
        getVolume: sinon.stub().returns({
          inspect: sinon.stub().resolves({
            Name: CACHE_NAME,
            Labels: { 'ocean-service': 'svc-1', 'ocean-node-instance': 'other-node' }
          })
        })
      }
    })
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    sinon.stub(CORE_LOGGER, 'warn')
    const res = await engine.ensureServiceCacheVolume(makeJob(), { features: {} })
    expect(chmod.called).to.equal(false)
    expect(res.ready).to.equal(false)
  })

  it('a volume that reports no labels after creation is NOT mounted (shared-daemon reuse race)', async () => {
    // 404 ⇒ create returns created:true, but the re-inspect shows an UNLABELED volume (Docker
    // returned a pre-existing same-named volume without applying our label spec).
    const inspect = sinon.stub()
    inspect.onFirstCall().rejects(notFound())
    inspect.resolves({ Name: CACHE_NAME, Labels: {} })
    const engine = makeEngine({
      docker: { getVolume: sinon.stub().returns({ inspect }) }
    })
    sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: true, quotaApplied: false })
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    sinon.stub(CORE_LOGGER, 'warn')
    const res = await engine.ensureServiceCacheVolume(makeJob(), { features: {} })
    expect(chmod.called).to.equal(false)
    expect(res.ready).to.equal(false)
  })

  it('create failure is non-fatal and skips chmod (no unlabeled volume via chmod)', async () => {
    const engine = makeEngine({
      docker: {
        getVolume: sinon.stub().returns({ inspect: sinon.stub().rejects(notFound()) })
      }
    })
    sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: false, quotaApplied: false })
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    sinon.stub(CORE_LOGGER, 'warn')
    const res = await engine.ensureServiceCacheVolume(makeJob(), { features: {} })
    expect(chmod.called).to.equal(false)
    // not ready ⇒ the caller must NOT mount it (else Docker auto-creates an unlabeled,
    // unsweepable volume that leaks after expiry)
    expect(res.ready).to.equal(false)
  })

  it('a non-404 inspect error aborts without creating/chmod', async () => {
    const boom: any = new Error('daemon down')
    boom.statusCode = 500
    const engine = makeEngine({
      docker: { getVolume: sinon.stub().returns({ inspect: sinon.stub().rejects(boom) }) }
    })
    const create = sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: true, quotaApplied: false })
    const chmod = sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    sinon.stub(CORE_LOGGER, 'warn')
    await engine.ensureServiceCacheVolume(makeJob(), { features: {} })
    expect(create.called).to.equal(false)
    expect(chmod.called).to.equal(false)
  })
})

describe('chmodServiceCacheVolume + runOneShotCacheChmod', () => {
  afterEach(() => sinon.restore())

  it('uses the service image first and never pulls a fallback', async () => {
    const engine = makeEngine()
    const run = sinon.stub(engine, 'runOneShotCacheChmod').resolves()
    const local = sinon.stub(engine, 'imageExistsLocally').resolves(false)
    await engine.chmodServiceCacheVolume(makeJob(), CACHE_NAME)
    expect(run.calledOnce).to.equal(true)
    expect(run.firstCall.args[0]).to.equal('my/image:tag')
    expect(local.called).to.equal(false)
  })

  it('falls back to a locally-present helper only when the service image fails', async () => {
    const engine = makeEngine()
    const run = sinon.stub(engine, 'runOneShotCacheChmod')
    run.onFirstCall().rejects(new Error('chmod: not found'))
    run.onSecondCall().resolves()
    sinon.stub(engine, 'imageExistsLocally').resolves(true)
    sinon.stub(CORE_LOGGER, 'warn')
    await engine.chmodServiceCacheVolume(makeJob(), CACHE_NAME)
    expect(run.callCount).to.equal(2)
    expect(run.secondCall.args[0]).to.equal('busybox')
  })

  it('never throws when no image can chmod (best-effort), warns', async () => {
    const engine = makeEngine()
    sinon.stub(engine, 'runOneShotCacheChmod').rejects(new Error('boom'))
    sinon.stub(engine, 'imageExistsLocally').resolves(false)
    const warn = sinon.stub(CORE_LOGGER, 'warn')
    await engine.chmodServiceCacheVolume(makeJob(), CACHE_NAME)
    expect(warn.called).to.equal(true)
  })

  it('runs as root, resource-boxed and locked down, with the cache mount', async () => {
    const container = {
      start: sinon.stub().resolves(),
      wait: sinon.stub().resolves({ StatusCode: 0 }),
      remove: sinon.stub().resolves()
    }
    const create = sinon.stub().resolves(container)
    const engine = makeEngine({ docker: { createContainer: create } })
    const mount = {
      Type: 'volume',
      Source: CACHE_NAME,
      Target: SERVICE_CACHE_PATH,
      ReadOnly: false
    }
    await engine.runOneShotCacheChmod('my/image:tag', mount, 'svc-1')
    const opts = create.firstCall.args[0]
    expect(opts.Image).to.equal('my/image:tag')
    expect(opts.Entrypoint).to.deep.equal(['chmod', '777', SERVICE_CACHE_PATH])
    expect(opts.User).to.equal('0:0')
    expect(opts.HostConfig.NetworkMode).to.equal('none')
    expect(opts.HostConfig.CapDrop).to.deep.equal(['ALL'])
    expect(opts.HostConfig.SecurityOpt).to.deep.equal(['no-new-privileges'])
    expect(opts.HostConfig.AutoRemove).to.equal(true)
    expect(opts.HostConfig.Memory).to.be.a('number').greaterThan(0)
    expect(opts.HostConfig.NanoCpus).to.be.a('number').greaterThan(0)
    expect(opts.HostConfig.PidsLimit).to.be.a('number').greaterThan(0)
    expect(opts.HostConfig.Mounts).to.deep.equal([mount])
    expect(container.remove.calledOnce).to.equal(true)
  })

  it('throws on a non-zero chmod exit so the fallback loop continues', async () => {
    const container = {
      start: sinon.stub().resolves(),
      wait: sinon.stub().resolves({ StatusCode: 1 }),
      remove: sinon.stub().resolves()
    }
    const engine = makeEngine({
      docker: { createContainer: sinon.stub().resolves(container) }
    })
    let threw = false
    try {
      await engine.runOneShotCacheChmod('img', {}, 'svc-1')
    } catch (e: any) {
      threw = true
      expect(e.message).to.include('status 1')
    }
    expect(threw).to.equal(true)
    // still cleaned up
    expect(container.remove.calledOnce).to.equal(true)
  })

  it('times out a hung chmod and still removes the container', async () => {
    const clock = sinon.useFakeTimers()
    const container = {
      start: sinon.stub().resolves(),
      wait: sinon.stub().returns(new Promise(() => {})), // never resolves
      remove: sinon.stub().resolves()
    }
    const engine = makeEngine({
      docker: { createContainer: sinon.stub().resolves(container) }
    })
    const p = engine.runOneShotCacheChmod('img', {}, 'svc-1')
    const assertion = p.then(
      () => expect.fail('expected timeout rejection'),
      (e: any) => {
        expect(e.message).to.include('timed out')
        expect(container.remove.calledOnce).to.equal(true)
      }
    )
    await clock.tickAsync(30_001)
    await assertion
    clock.restore()
  })
})

describe('removeServiceCacheVolume', () => {
  afterEach(() => sinon.restore())

  it('returns true after a real removal', async () => {
    const engine = makeEngine({
      docker: { getVolume: sinon.stub().returns({ remove: sinon.stub().resolves() }) }
    })
    expect(await engine.removeServiceCacheVolume('svc-1')).to.equal(true)
    expect(engine.docker.getVolume.calledOnceWith(CACHE_NAME)).to.equal(true)
  })

  it('returns false and never throws when the volume is already gone (404)', async () => {
    const engine = makeEngine({
      docker: {
        getVolume: sinon.stub().returns({ remove: sinon.stub().rejects(notFound()) })
      }
    })
    expect(await engine.removeServiceCacheVolume('svc-1')).to.equal(false)
  })
})

describe('sweepOrphanedServiceCacheVolumes (shared-daemon safety)', () => {
  beforeEach(stubOceanNodeAbsent)
  afterEach(() => sinon.restore())

  it('filters listVolumes by THIS node instance label and only reconciles its own volumes', async () => {
    const listVolumes = sinon.stub().resolves({
      Volumes: [
        {
          Name: 'ocean-svc-cache-expired',
          Labels: { 'ocean-service': 'expired', 'ocean-node-instance': 'node-hash' }
        },
        {
          Name: 'ocean-svc-cache-running',
          Labels: { 'ocean-service': 'running', 'ocean-node-instance': 'node-hash' }
        },
        { Name: 'ocean-svc-cache-gone', Labels: { 'ocean-node-instance': 'node-hash' } },
        // foreign node's volume: carries the daemon prefix but NOT this node's label
        {
          Name: 'ocean-svc-cache-foreign',
          Labels: { 'ocean-node-instance': 'other-node' }
        },
        // unlabeled (e.g. Docker-auto-created on another node): never touched
        { Name: 'ocean-svc-cache-unlabeled' }
      ]
    })
    const engine = makeEngine({ docker: { listVolumes } })
    engine.db = {
      getServiceJob: sinon.stub().callsFake((id: string) => {
        if (id === 'expired')
          return Promise.resolve([{ status: ServiceStatusNumber.Expired }])
        if (id === 'running')
          return Promise.resolve([{ status: ServiceStatusNumber.Running }])
        return Promise.resolve([]) // 'gone'
      })
    }
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    const removed = await engine.sweepOrphanedServiceCacheVolumes()
    // the daemon filter asked for exactly this node's label
    expect(listVolumes.firstCall.args[0]).to.deep.equal({
      filters: { label: ['ocean-node-instance=node-hash'] }
    })
    expect(remove.calledWith('expired')).to.equal(true)
    expect(remove.calledWith('gone')).to.equal(true)
    expect(remove.calledWith('running')).to.equal(false)
    expect(remove.calledWith('foreign')).to.equal(false)
    expect(remove.calledWith('unlabeled')).to.equal(false)
    expect(removed).to.equal(2)
  })

  it('does not inflate the count when a removal silently fails', async () => {
    const engine = makeEngine({
      docker: {
        listVolumes: sinon.stub().resolves({
          Volumes: [
            {
              Name: 'ocean-svc-cache-a',
              Labels: { 'ocean-service': 'a', 'ocean-node-instance': 'node-hash' }
            },
            {
              Name: 'ocean-svc-cache-b',
              Labels: { 'ocean-service': 'b', 'ocean-node-instance': 'node-hash' }
            }
          ]
        })
      }
    })
    engine.db = { getServiceJob: sinon.stub().resolves([]) } // both gone
    const remove = sinon.stub(engine, 'removeServiceCacheVolume')
    remove.withArgs('a').resolves(true)
    remove.withArgs('b').resolves(false) // failed/already-gone
    sinon.stub(CORE_LOGGER, 'info')
    expect(await engine.sweepOrphanedServiceCacheVolumes()).to.equal(1)
  })

  it('a getServiceJob failure skips that volume and continues', async () => {
    const engine = makeEngine({
      docker: {
        listVolumes: sinon.stub().resolves({
          Volumes: [
            {
              Name: 'ocean-svc-cache-a',
              Labels: { 'ocean-service': 'a', 'ocean-node-instance': 'node-hash' }
            },
            {
              Name: 'ocean-svc-cache-b',
              Labels: { 'ocean-service': 'b', 'ocean-node-instance': 'node-hash' }
            }
          ]
        })
      }
    })
    engine.db = {
      getServiceJob: sinon
        .stub()
        .callsFake((id: string) =>
          id === 'a' ? Promise.reject(new Error('db down')) : Promise.resolve([])
        )
    }
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    sinon.stub(CORE_LOGGER, 'warn')
    sinon.stub(CORE_LOGGER, 'info')
    const removed = await engine.sweepOrphanedServiceCacheVolumes()
    expect(remove.calledOnceWith('b')).to.equal(true)
    expect(removed).to.equal(1)
  })

  it('a listVolumes failure is non-fatal', async () => {
    const engine = makeEngine({
      docker: { listVolumes: sinon.stub().rejects(new Error('daemon down')) }
    })
    sinon.stub(CORE_LOGGER, 'warn')
    expect(await engine.sweepOrphanedServiceCacheVolumes()).to.equal(0)
  })
})

describe('lifecycle integration: stop retention, expiry removal, cleanup backstop', () => {
  afterEach(() => sinon.restore())

  it('a plain stop and a DiskQuotaExceeded stop do NOT remove the cache volume', async () => {
    for (const reason of [undefined, ServiceStatusNumber.DiskQuotaExceeded]) {
      const job = makeJob({ containerId: 'c1', networkId: 'n1', endpoints: [] as any })
      const container = { stop: sinon.stub().resolves(), remove: sinon.stub().resolves() }
      const engine = makeEngine({
        db: {
          getServiceJob: sinon.stub().resolves([job]),
          updateServiceJob: sinon.stub().resolves(1)
        },
        docker: { getContainer: sinon.stub().returns(container) }
      })
      sinon.stub(engine, 'logServiceDockerState').resolves()
      sinon.stub(engine, 'captureFinalServiceSnapshot').resolves()
      sinon.stub(engine, 'saveServiceLogs').resolves()
      sinon.stub(engine, 'archiveServiceOutputs').resolves()
      sinon.stub(engine, 'removeServiceNetwork').resolves()
      sinon.stub(engine, 'releaseCpus')
      const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
      await engine.doStopService(job.serviceId, job.owner, false, false, reason)
      expect(remove.called, `reason=${String(reason)}`).to.equal(false)
    }
  })

  it('expiry removes the cache volume, only after the Expired write (and only when torn down)', async () => {
    const svc = makeJob({ expiresAt: Date.now() - 1000, endpoints: [] as any })
    const stoppedJob = makeJob({
      status: ServiceStatusNumber.Stopped,
      expiresAt: Date.now() - 1000,
      endpoints: [] as any
    })
    const update = sinon.stub().resolves(1)
    const engine = makeEngine({
      db: {
        getServiceJob: sinon.stub().resolves([stoppedJob]),
        updateServiceJob: update
      }
    })
    sinon
      .stub(engine, 'doStopService')
      .resolves({ ...stoppedJob, status: ServiceStatusNumber.Stopped })
    sinon.stub(engine, 'freeTlsPorts').resolves(true)
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    await engine.expireService(svc)
    expect(remove.calledOnceWith('svc-1')).to.equal(true)
    sinon.assert.callOrder(update, remove)
  })

  it('expiry does NOT remove the cache volume when teardown did not complete', async () => {
    const svc = makeJob({ expiresAt: Date.now() - 1000 })
    const engine = makeEngine({
      db: { getServiceJob: sinon.stub(), updateServiceJob: sinon.stub() }
    })
    // doStopService returns a still-running job (teardown failed) → expiry bails out
    sinon
      .stub(engine, 'doStopService')
      .resolves({ ...svc, status: ServiceStatusNumber.Running })
    sinon.stub(CORE_LOGGER, 'throttled')
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    await engine.expireService(svc)
    expect(remove.called).to.equal(false)
  })

  it('cleanupExpiredServiceOutputs runs the sweep, and a sweep failure does not block archive cleanup', async () => {
    const engine = makeEngine({
      db: { getExpiredServiceJobsBefore: sinon.stub().resolves([]) }
    })
    sinon.stub(engine, 'getComputeEnvironments').resolves([])
    sinon.stub(CORE_LOGGER, 'warn')
    const sweep = sinon
      .stub(engine, 'sweepOrphanedServiceCacheVolumes')
      .rejects(new Error('sweep boom'))
    const cleaned = await engine.cleanupExpiredServiceOutputs()
    expect(sweep.calledOnce).to.equal(true)
    expect(cleaned).to.equal(0) // archive cleanup still ran despite the sweep failure
  })
})

describe('getComputeEnvironments advertises serviceCache', () => {
  afterEach(() => sinon.restore())

  it('surfaces features.serviceCache (default-on) alongside the other feature flags', async () => {
    const engine = makeEngine({
      docker: {},
      envs: [
        {
          id: 'env-1',
          fees: { '8996': [] },
          features: { computeJobs: true, services: true, serviceCache: true }
        }
      ]
    })
    sinon.stub(engine, 'buildServiceOnDemandPortInfo').resolves(undefined)
    sinon.stub(engine, 'getUsedResources').resolves({
      totalJobs: 0,
      totalFreeJobs: 0,
      usedResources: {},
      usedFreeResources: {},
      queuedJobs: 0,
      queuedFreeJobs: 0,
      maxWaitTime: 0,
      maxWaitTimeFree: 0,
      maxRunningTime: 0,
      maxRunningTimeFree: 0
    })
    const [env] = await engine.getComputeEnvironments()
    expect(env.features.serviceCache).to.equal(true)
    expect(env.features.computeJobs).to.equal(true)
    expect(env.features.services).to.equal(true)
    expect(env.features).to.have.property('secureTls') // runtime flag still stamped
  })
})

describe('restart cache behaviour (auto-wipe only on disk-quota)', () => {
  afterEach(() => sinon.restore())

  const OWNER = '0x0000000000000000000000000000000000000001'

  function stubContainer(overrides: Record<string, any> = {}) {
    return {
      stop: sinon.stub().resolves(),
      remove: sinon.stub().resolves(),
      start: sinon.stub().resolves(),
      ...overrides
    }
  }

  function makeRestartEngine(job: ServiceJob): any {
    const engine: any = Object.create(C2DEngineDocker.prototype)
    engine.envs = [{ id: 'env-1', features: {} }]
    engine.getC2DConfig = () => ({
      hash: 'node-hash',
      connection: { serviceOnDemand: {} }
    })
    engine.getConfig = () => ({})
    engine.clusterConfig = {
      hash: 'node-hash',
      connection: { resources: [], serviceOnDemand: {} }
    }
    engine.serviceLockHolderId = 'test-holder'
    engine.cpuAllocations = new Map()
    engine.serviceOpsInFlight = new Set()
    engine.serviceOpPromises = new Set()
    engine.stopped = false
    engine.isInternalLoopRunning = false
    engine.cronTimer = null
    engine.setNewTimer = sinon.stub()
    engine.checkRunningServices = sinon.stub().resolves()
    engine.serviceDiskCheckedAt = new Map()
    engine.serviceDiskUnmeasured = new Map()
    engine.serviceDiskSamples = new Map()
    const newContainer: any = { ...stubContainer(), id: 'newc' }
    engine.docker = {
      getNetwork: sinon.stub().returns({
        inspect: sinon.stub().rejects(notFound()),
        remove: sinon.stub().resolves()
      }),
      getContainer: sinon.stub().returns(stubContainer()),
      createNetwork: sinon.stub().resolves({ id: 'newnet' }),
      createContainer: sinon.stub().resolves(newContainer),
      getVolume: sinon.stub().returns({
        inspect: sinon.stub().rejects(notFound()),
        remove: sinon.stub().resolves()
      }),
      // image declares no extra VOLUMEs → the hard-cap gate allows it
      getImage: sinon.stub().returns({
        inspect: sinon.stub().resolves({ Config: { Volumes: null } })
      })
    }
    engine.db = {
      getServiceJob: sinon.stub().resolves([job]),
      updateServiceJob: sinon.stub().resolves(1),
      acquireServiceLock: sinon.stub().resolves(true),
      releaseServiceLock: sinon.stub().resolves(),
      refreshServiceLocks: sinon.stub().resolves(),
      isServiceLocked: sinon.stub().resolves(false)
    }
    engine.pullImageRef = sinon.stub().resolves()
    sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: true, quotaApplied: false })
    sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    // Label verification is covered in the ensureServiceCacheVolume describe; here treat the
    // volume as owned so these cases stay about wipe / re-attach / hard-cap mount behaviour.
    sinon.stub(engine, 'cacheVolumeHasOwnLabels').returns(true)
    sinon.stub(engine, 'logServiceDockerState').resolves()
    sinon.stub(engine, 'captureFinalServiceSnapshot').resolves()
    sinon.stub(engine, 'saveServiceLogs').resolves()
    return engine
  }

  function baseJob(overrides: Partial<ServiceJob> = {}): ServiceJob {
    return {
      serviceId: 'svc-1',
      clusterHash: 'node-hash',
      environment: 'env-1',
      owner: OWNER,
      image: 'img',
      tag: 'latest',
      containerImage: 'img:latest',
      containerId: '', // disk-stopped services have no container
      networkId: '',
      status: ServiceStatusNumber.Running,
      statusText: 'Running',
      dateCreated: new Date(0).toISOString(),
      expiresAt: Date.now() + 3600_000,
      duration: 3600,
      exposedPorts: [8888],
      endpoints: [
        { containerPort: 8888, hostPort: 31555, url: 'http://localhost:31555' }
      ],
      resources: [],
      payment: {
        chainId: 8996,
        token: '0xt',
        lockTx: '0xl',
        claimTx: '0xc',
        cancelTx: '',
        cost: 5
      },
      ...overrides
    } as ServiceJob
  }

  async function drain(engine: any) {
    await Promise.allSettled([...engine.serviceOpPromises])
  }

  it('a normal restart re-attaches the cache (no removal) and mounts it on the new container', async () => {
    const job = baseJob({ status: ServiceStatusNumber.Stopped, containerId: '' })
    const engine = makeRestartEngine(job)
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    await engine.restartService('svc-1', OWNER)
    await drain(engine)
    expect(remove.called).to.equal(false)
    const mounts = engine.docker.createContainer.firstCall.args[0].HostConfig.Mounts
    expect(mounts).to.deep.include({
      Type: 'volume',
      Source: CACHE_NAME,
      Target: SERVICE_CACHE_PATH,
      ReadOnly: false
    })
  })

  it('a DiskQuotaExceeded restart wipes the cache BEFORE re-creating it', async () => {
    const job = baseJob({
      status: ServiceStatusNumber.DiskQuotaExceeded,
      statusText: 'DiskQuotaExceeded',
      containerId: ''
    })
    const engine = makeRestartEngine(job)
    const ensure = sinon.spy(engine, 'ensureServiceCacheVolume')
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    await engine.restartService('svc-1', OWNER)
    await drain(engine)
    expect(remove.calledOnceWith('svc-1')).to.equal(true)
    sinon.assert.callOrder(remove, ensure)
    // still mounted on the new (fresh) container
    const mounts = engine.docker.createContainer.firstCall.args[0].HostConfig.Mounts
    expect(mounts.some((m: any) => m.Source === CACHE_NAME)).to.equal(true)
  })

  it('hard-cap active: restart caps root at <disk>G, quotas the cache volume, sets + persists the flag', async () => {
    const job = baseJob({
      status: ServiceStatusNumber.Stopped,
      containerId: '',
      resources: [{ id: 'disk', amount: 20 } as any]
    })
    const engine = makeRestartEngine(job)
    engine.diskHardCapCapability = { root: true, volume: true }
    // cache volume quota survives
    ;(engine.createDockerVolume as sinon.SinonStub).resolves({
      created: true,
      quotaApplied: true
    })
    await engine.restartService('svc-1', OWNER)
    await drain(engine)
    // container root capped at <disk>G
    const hostConfig = engine.docker.createContainer.firstCall.args[0].HostConfig
    expect(hostConfig.StorageOpt).to.deep.equal({ size: '20G' })
    // cache volume created with a <disk>G size DriverOpt
    expect(
      (engine.createDockerVolume as sinon.SinonStub).firstCall.args[0].DriverOpts
    ).to.deep.equal({ size: '20G' })
    // monitor OFF + persisted
    expect(job.diskHardCapped).to.equal(true)
    expect(
      engine.db.updateServiceJob.calledWith(sinon.match({ diskHardCapped: true }))
    ).to.equal(true)
  })

  it('hard-cap active but the volume quota is stripped mid-flight ⇒ flag false ⇒ monitor runs', async () => {
    const job = baseJob({
      status: ServiceStatusNumber.Stopped,
      containerId: '',
      resources: [{ id: 'disk', amount: 20 } as any]
    })
    const engine = makeRestartEngine(job)
    engine.diskHardCapCapability = { root: true, volume: true }
    // daemon accepted the volume but dropped its quota (despite the probe)
    ;(engine.createDockerVolume as sinon.SinonStub).resolves({
      created: true,
      quotaApplied: false
    })
    await engine.restartService('svc-1', OWNER)
    await drain(engine)
    // StorageOpt was still requested on the container, but one area is uncapped → NOT hard-capped
    expect(job.diskHardCapped).to.equal(false)
  })

  it('hard-cap refused when the image declares an extra VOLUME ⇒ monitor kept', async () => {
    const job = baseJob({
      status: ServiceStatusNumber.Stopped,
      containerId: '',
      resources: [{ id: 'disk', amount: 20 } as any]
    })
    const engine = makeRestartEngine(job)
    engine.diskHardCapCapability = { root: true, volume: true }
    ;(engine.createDockerVolume as sinon.SinonStub).resolves({
      created: true,
      quotaApplied: true
    })
    // image declares /root beyond the capped /tmp/cache_bucket → gate refuses hard-cap
    engine.docker.getImage = sinon.stub().returns({
      inspect: sinon.stub().resolves({ Config: { Volumes: { '/root': {} } } })
    })
    await engine.restartService('svc-1', OWNER)
    await drain(engine)
    expect(job.diskHardCapped).to.equal(false)
    // no root StorageOpt was requested either (hard-cap off)
    expect(
      engine.docker.createContainer.firstCall.args[0].HostConfig.StorageOpt
    ).to.equal(undefined)
  })

  it('explicit wipeCache=true wipes the cache before re-create, regardless of status', async () => {
    const job = baseJob({ status: ServiceStatusNumber.Stopped, containerId: '' })
    const engine = makeRestartEngine(job)
    const ensure = sinon.spy(engine, 'ensureServiceCacheVolume')
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    await engine.restartService(
      'svc-1',
      OWNER,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true // requestWipeCache
    )
    await drain(engine)
    expect(remove.calledOnceWith('svc-1')).to.equal(true)
    sinon.assert.callOrder(remove, ensure)
  })

  it('wipeCache omitted on a normal restart reuses the cache (no removal)', async () => {
    const job = baseJob({ status: ServiceStatusNumber.Stopped, containerId: '' })
    const engine = makeRestartEngine(job)
    const remove = sinon.stub(engine, 'removeServiceCacheVolume').resolves(true)
    await engine.restartService('svc-1', OWNER) // no wipeCache arg
    await drain(engine)
    expect(remove.called).to.equal(false)
  })

  it('cache volume create failure ⇒ the new container mounts NO cache (no unlabeled auto-create)', async () => {
    const job = baseJob({ status: ServiceStatusNumber.Stopped, containerId: '' })
    const engine = makeRestartEngine(job)
    sinon.stub(CORE_LOGGER, 'warn')
    // explicit, labeled create fails ⇒ ensureServiceCacheVolume reports not-ready
    ;(engine.createDockerVolume as sinon.SinonStub).resolves({
      created: false,
      quotaApplied: false
    })
    await engine.restartService('svc-1', OWNER)
    await drain(engine)
    const mounts = engine.docker.createContainer.firstCall.args[0].HostConfig.Mounts
    expect(mounts.some((m: any) => m.Source === CACHE_NAME)).to.equal(false)
  })

  it('serviceCache disabled ⇒ monitor-only: no root StorageOpt even with hard-cap active', async () => {
    const job = baseJob({
      status: ServiceStatusNumber.Stopped,
      containerId: '',
      resources: [{ id: 'disk', amount: 20 } as any]
    })
    const engine = makeRestartEngine(job)
    // cache off for this env: the ~2x both-areas cap cannot hold with no cache volume
    engine.envs = [{ id: 'env-1', features: { serviceCache: false } }]
    engine.diskHardCapCapability = { root: true, volume: true }
    await engine.restartService('svc-1', OWNER)
    await drain(engine)
    const hostConfig = engine.docker.createContainer.firstCall.args[0].HostConfig
    expect(hostConfig.StorageOpt).to.equal(undefined) // root NOT hard-capped
    expect(job.diskHardCapped).to.equal(false) // monitor stays on
  })
})
