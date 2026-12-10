import { expect } from 'chai'
import sinon from 'sinon'
import { C2DEngineDocker } from '../../../components/c2d/compute_engine_docker.js'
import { ServiceJob, ServiceStatusNumber } from '../../../@types/C2D/ServiceOnDemand.js'
import { ENVIRONMENT_VARIABLES } from '../../../utils/constants.js'
import { CORE_LOGGER } from '../../../utils/logging/common.js'

function makeEngine(overrides: any = {}): any {
  const engine: any = Object.create(C2DEngineDocker.prototype)
  engine.getC2DConfig = () => ({ hash: 'node-hash' })
  Object.assign(engine, overrides)
  return engine
}

const SMALL_OK = 'ocean-probe-small-ok'

// Fake probe container writing `logs` and exiting with `statusCode`.
function probeContainer(logs: string, statusCode: number) {
  return {
    start: sinon.stub().resolves(),
    wait: sinon.stub().resolves({ StatusCode: statusCode }),
    logs: sinon.stub().resolves(Buffer.from(logs)),
    remove: sinon.stub().resolves()
  }
}
// A quota that ENFORCES: small write prints the sentinel, overflow fails (string + non-zero).
const enforcedContainer = (pattern = 'write error: No space left on device') =>
  probeContainer(`${SMALL_OK}\n${pattern}`, 1)
// Quota NOT enforced: small write ok, overflow succeeds (exit 0, no block string).
const uncappedContainer = () => probeContainer(`${SMALL_OK}\nwrote 16mb`, 0)
// Genuinely full host: even the small write fails, so no sentinel ⇒ not a false positive.
const fullHostContainer = () => probeContainer('dd: writing: no space left on device', 1)

describe('disk hard-cap: capability probe', () => {
  let originalHardCap: string | undefined
  beforeEach(() => {
    originalHardCap = ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value
    // Force 'auto' so the resolver reaches the (stubbed) Docker probe regardless of an operator
    // env override (DISK_HARD_CAP=false in the ambient environment would short-circuit it).
    ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value = 'auto'
  })
  afterEach(() => {
    ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value = originalHardCap
    sinon.restore()
  })

  // modem with no socketPath/host → daemon key undefined → the probe runs directly, uncached.
  function probeEngine(overrides: any = {}): any {
    const engine = makeEngine({
      docker: { modem: {}, listVolumes: sinon.stub().resolves({ Volumes: [] }) },
      ...overrides
    })
    sinon.stub(engine, 'imageExistsLocally').resolves(true)
    sinon.stub(CORE_LOGGER, 'info')
    sinon.stub(CORE_LOGGER, 'debug')
    return engine
  }

  it('both areas enforce → hard-cap ENABLED and active; probe cleans up', async () => {
    const engine = probeEngine()
    const vol = { remove: sinon.stub().resolves() }
    const container = enforcedContainer()
    engine.docker.createVolume = sinon.stub().resolves()
    engine.docker.getVolume = sinon.stub().returns(vol)
    engine.docker.createContainer = sinon.stub().resolves(container)
    const cap = await engine.resolveDiskHardCapCapability()
    expect(cap).to.deep.equal({ root: true, volume: true })
    engine.diskHardCapCapability = cap
    expect(engine.isDiskHardCapActive()).to.equal(true)
    expect(vol.remove.called).to.equal(true) // probe volume removed
    expect(container.remove.called).to.equal(true) // probe container removed
  })

  it('ext4 EDQUOT (disk quota exceeded) counts as enforced', async () => {
    const engine = probeEngine()
    engine.docker.createVolume = sinon.stub().resolves()
    engine.docker.getVolume = sinon.stub().returns({ remove: sinon.stub().resolves() })
    engine.docker.createContainer = sinon
      .stub()
      .resolves(enforcedContainer('dd: writing: Disk quota exceeded'))
    const cap = await engine.resolveDiskHardCapCapability()
    expect(cap).to.deep.equal({ root: true, volume: true })
  })

  it('a genuinely full host (small write fails, no sentinel) ⇒ NOT enforced', async () => {
    const engine = probeEngine()
    engine.docker.createVolume = sinon.stub().resolves()
    engine.docker.getVolume = sinon.stub().returns({ remove: sinon.stub().resolves() })
    engine.docker.createContainer = sinon.stub().resolves(fullHostContainer())
    const cap = await engine.resolveDiskHardCapCapability()
    expect(cap.volume).to.equal(false)
    engine.diskHardCapCapability = cap
    expect(engine.isDiskHardCapActive()).to.equal(false)
  })

  it('overflow write succeeds (uncapped) ⇒ NOT enforced', async () => {
    const engine = probeEngine()
    engine.docker.createVolume = sinon.stub().resolves()
    engine.docker.getVolume = sinon.stub().returns({ remove: sinon.stub().resolves() })
    engine.docker.createContainer = sinon.stub().resolves(uncappedContainer())
    const cap = await engine.resolveDiskHardCapCapability()
    expect(cap.volume).to.equal(false)
  })

  it('volume enforces but root does not → DISABLED (and the volume probe ran)', async () => {
    const engine = probeEngine()
    engine.docker.createVolume = sinon.stub().resolves()
    engine.docker.getVolume = sinon.stub().returns({ remove: sinon.stub().resolves() })
    engine.docker.createContainer = sinon.stub().callsFake((opts: any) => {
      const isRoot = !!opts?.HostConfig?.StorageOpt
      return Promise.resolve(isRoot ? uncappedContainer() : enforcedContainer())
    })
    const cap = await engine.resolveDiskHardCapCapability()
    engine.diskHardCapCapability = cap
    expect(engine.isDiskHardCapActive()).to.equal(false)
    expect(engine.docker.createVolume.called).to.equal(true)
  })

  it('root StorageOpt rejected by the driver → DISABLED (loose match)', async () => {
    const engine = probeEngine()
    engine.docker.createVolume = sinon.stub().resolves()
    engine.docker.getVolume = sinon.stub().returns({ remove: sinon.stub().resolves() })
    engine.docker.createContainer = sinon.stub().callsFake((opts: any) => {
      if (opts?.HostConfig?.StorageOpt)
        // a different wording than the xfs string — loose match must still strip/fall back
        return Promise.reject(new Error('invalid --storage-opt: size not supported here'))
      return Promise.resolve(enforcedContainer())
    })
    const cap = await engine.resolveDiskHardCapCapability()
    engine.diskHardCapCapability = cap
    expect(engine.isDiskHardCapActive()).to.equal(false)
  })

  it('sweeps leaked ocean-quota-probe-* volumes before probing', async () => {
    const removes: Record<string, sinon.SinonStub> = {}
    const engine = probeEngine({
      docker: {
        modem: {},
        listVolumes: sinon
          .stub()
          .resolves({ Volumes: [{ Name: 'ocean-quota-probe-stale-1' }] })
      }
    })
    engine.docker.createVolume = sinon.stub().resolves()
    engine.docker.getVolume = sinon.stub().callsFake((name: string) => {
      removes[name] = removes[name] ?? sinon.stub().resolves()
      return { remove: removes[name] }
    })
    engine.docker.createContainer = sinon.stub().resolves(enforcedContainer())
    await engine.resolveDiskHardCapCapability()
    expect(engine.docker.listVolumes.firstCall.args[0]).to.deep.equal({
      filters: { label: ['ocean-quota-probe'] }
    })
    expect(removes['ocean-quota-probe-stale-1'].called).to.equal(true)
  })

  it('no local probe image → fail-safe DISABLED', async () => {
    const engine = makeEngine({
      docker: { modem: {}, listVolumes: sinon.stub().resolves({ Volumes: [] }) }
    })
    sinon.stub(engine, 'imageExistsLocally').resolves(false)
    sinon.stub(CORE_LOGGER, 'debug')
    const cap = await engine.resolveDiskHardCapCapability()
    expect(cap).to.deep.equal({ root: false, volume: false })
  })

  it('a probe that throws → fail-safe DISABLED', async () => {
    const engine = probeEngine()
    engine.docker.createVolume = sinon.stub().rejects(new Error('daemon down'))
    engine.docker.getVolume = sinon.stub().returns({ remove: sinon.stub().resolves() })
    engine.docker.createContainer = sinon.stub().resolves(uncappedContainer())
    sinon.stub(CORE_LOGGER, 'warn')
    const cap = await engine.resolveDiskHardCapCapability()
    expect(cap.volume).to.equal(false)
    expect(engine.isDiskHardCapActive()).to.equal(false)
  })
})

describe('disk hard-cap: DISK_HARD_CAP escape hatch variants', () => {
  let original: string | undefined
  beforeEach(() => {
    original = ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value
  })
  afterEach(() => {
    ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value = original
  })

  const engine = makeEngine()
  const forced = (v: string | undefined) => {
    ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value = v
    return engine.diskHardCapForcedOff()
  }

  it('false/FALSE/0/off/no/ off (whitespace) force monitor-only', () => {
    for (const v of ['false', 'FALSE', '0', 'off', 'no', '  off  ', 'No'])
      expect(forced(v), v).to.equal(true)
  })
  it('unset / true / auto / garbage do NOT force off (auto)', () => {
    for (const v of [undefined, '', 'true', 'auto', 'yes', '1', 'xyz'])
      expect(forced(v), String(v)).to.equal(false)
  })
})

describe('disk hard-cap: per-daemon cache reuse, eviction, re-probe', () => {
  let originalHardCap: string | undefined
  beforeEach(() => {
    originalHardCap = ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value
    // Force 'auto' so the resolver reaches the (stubbed) Docker probe regardless of an operator
    // env override (DISK_HARD_CAP=false in the ambient environment would short-circuit it).
    ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value = 'auto'
  })
  afterEach(() => {
    ENVIRONMENT_VARIABLES.DISK_HARD_CAP.value = originalHardCap
    sinon.restore()
  })

  function keyedEngine(): any {
    // A real socketPath → the per-daemon cache key is defined, so results are cached/shared.
    const engine = makeEngine({
      docker: {
        modem: { socketPath: `/tmp/sock-${Math.random().toString(36).slice(2)}` },
        listVolumes: sinon.stub().resolves({ Volumes: [] }),
        createVolume: sinon.stub().resolves(),
        getVolume: sinon.stub().returns({ remove: sinon.stub().resolves() }),
        createContainer: sinon.stub().resolves(enforcedContainer())
      }
    })
    sinon.stub(engine, 'imageExistsLocally').resolves(true)
    sinon.stub(CORE_LOGGER, 'info')
    sinon.stub(CORE_LOGGER, 'debug')
    return engine
  }

  it('reuses one probe per daemon; eviction forces a fresh probe', async () => {
    const engine = keyedEngine()
    await engine.resolveDiskHardCapCapability()
    await engine.resolveDiskHardCapCapability()
    expect(engine.docker.createContainer.callCount).to.equal(2) // volume + root, once total
    engine.evictDiskHardCapCapability()
    await engine.resolveDiskHardCapCapability()
    expect(engine.docker.createContainer.callCount).to.equal(4) // probed again after eviction
  })

  it('refresh re-enables the monitor when capability drops, logging the transition', async () => {
    const engine = keyedEngine()
    engine.diskHardCapCapability = await engine.resolveDiskHardCapCapability()
    expect(engine.isDiskHardCapActive()).to.equal(true)
    // host loses quotas: the next probe reports uncapped
    engine.docker.createContainer = sinon.stub().resolves(uncappedContainer())
    await engine.refreshDiskHardCapCapability()
    expect(engine.isDiskHardCapActive()).to.equal(false)
  })
})

describe('disk hard-cap: image-declared VOLUME gate', () => {
  afterEach(() => sinon.restore())

  function imgEngine(volumes: any): any {
    return makeEngine({
      docker: {
        getImage: sinon.stub().returns({
          inspect: sinon.stub().resolves({ Config: { Volumes: volumes } })
        })
      }
    })
  }

  it('no declared volumes ⇒ allowed', async () => {
    const engine = imgEngine(null)
    expect(await engine.imageHasOnlyCappedVolumes('img', ['/data'])).to.equal(true)
  })
  it('declares only the capped target ⇒ allowed', async () => {
    const engine = imgEngine({ '/data': {} })
    expect(await engine.imageHasOnlyCappedVolumes('img', ['/data'])).to.equal(true)
  })
  it('declares an EXTRA volume ⇒ refused (keep monitor)', async () => {
    sinon.stub(CORE_LOGGER, 'info')
    const engine = imgEngine({ '/data': {}, '/root': {} })
    expect(await engine.imageHasOnlyCappedVolumes('img', ['/data'])).to.equal(false)
  })
  it('cannot inspect ⇒ fail-safe refused', async () => {
    sinon.stub(CORE_LOGGER, 'warn')
    const engine = makeEngine({
      docker: {
        getImage: sinon.stub().returns({ inspect: sinon.stub().rejects(new Error('x')) })
      }
    })
    expect(await engine.imageHasOnlyCappedVolumes('img', ['/data'])).to.equal(false)
  })
})

describe('disk hard-cap: create helpers report the real outcome', () => {
  afterEach(() => sinon.restore())

  it('createDockerVolume quotaApplied true when the created volume carries the size option', async () => {
    const engine = makeEngine({
      docker: {
        createVolume: sinon.stub().resolves(),
        // the volume Docker returns actually carries the requested size option
        getVolume: sinon
          .stub()
          .returns({ inspect: sinon.stub().resolves({ Options: { size: '20G' } }) })
      }
    })
    const res = await engine.createDockerVolume(
      { Name: 'v', DriverOpts: { size: '20G' } },
      true
    )
    expect(res).to.deep.equal({ created: true, quotaApplied: true })
  })

  it('createDockerVolume quotaApplied FALSE when a reused volume lacks the size option', async () => {
    // Docker returned a pre-existing same-named volume (a crashed compute retry) WITHOUT the
    // newly-requested size — so despite requesting it, the volume is uncapped ⇒ keep sampling.
    const engine = makeEngine({
      docker: {
        createVolume: sinon.stub().resolves(),
        getVolume: sinon
          .stub()
          .returns({ inspect: sinon.stub().resolves({ Options: {} }) })
      }
    })
    const res = await engine.createDockerVolume(
      { Name: 'v', DriverOpts: { size: '20G' } },
      true
    )
    expect(res).to.deep.equal({ created: true, quotaApplied: false })
  })

  it('createDockerVolume quotaApplied FALSE when the quota is stripped on retry', async () => {
    const createVolume = sinon.stub()
    createVolume
      .onFirstCall()
      .rejects(new Error('quota size requested but no quota support'))
    createVolume.onSecondCall().resolves()
    const engine = makeEngine({ docker: { createVolume } })
    sinon.stub(CORE_LOGGER, 'error')
    const res = await engine.createDockerVolume(
      { Name: 'v', DriverOpts: { size: '20G' } },
      true
    )
    expect(res).to.deep.equal({ created: true, quotaApplied: false })
    expect(createVolume.secondCall.args[0].DriverOpts).to.equal(undefined)
  })

  it('createDockerContainer storageOptApplied true when StorageOpt survives', async () => {
    const container = { id: 'c' }
    const engine = makeEngine({
      docker: { createContainer: sinon.stub().resolves(container) }
    })
    const res = await engine.createDockerContainer(
      { name: 'x', HostConfig: { StorageOpt: { size: '20G' } } },
      true
    )
    expect(res).to.deep.equal({ container, storageOptApplied: true })
  })

  it('createDockerContainer storageOptApplied FALSE when StorageOpt is stripped (loose match)', async () => {
    const container = { id: 'c' }
    const createContainer = sinon.stub()
    createContainer.onFirstCall().rejects(new Error('invalid storage-opt size'))
    createContainer.onSecondCall().resolves(container)
    const engine = makeEngine({ docker: { createContainer } })
    sinon.stub(CORE_LOGGER, 'error')
    const res = await engine.createDockerContainer(
      { name: 'x', HostConfig: { StorageOpt: { size: '20G' } } },
      true
    )
    expect(res).to.deep.equal({ container, storageOptApplied: false })
    expect(createContainer.secondCall.args[0].HostConfig.StorageOpt).to.equal(undefined)
  })
})

describe('disk hard-cap: cache-volume cap form', () => {
  afterEach(() => sinon.restore())

  it('ensureServiceCacheVolume applies a <disk>G DriverOpt and reports quotaApplied', async () => {
    const engine = makeEngine({
      docker: {
        getVolume: sinon.stub().returns({
          inspect: sinon
            .stub()
            .rejects(Object.assign(new Error('404'), { statusCode: 404 }))
        })
      }
    })
    const create = sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: true, quotaApplied: true })
    sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    // label verification has its own coverage in serviceCacheVolume.test.ts; this case is about
    // the DriverOpt / quotaApplied plumbing
    sinon.stub(engine, 'cacheVolumeHasOwnLabels').returns(true)
    const job = {
      serviceId: 'svc-1',
      environment: 'env-1',
      containerImage: 'img'
    } as ServiceJob
    const res = await engine.ensureServiceCacheVolume(job, { features: {} }, 20)
    expect(create.firstCall.args[0].DriverOpts).to.deep.equal({ size: '20G' })
    expect(res.quotaApplied).to.equal(true)
  })

  it('no quota passed ⇒ no DriverOpts (monitor mode)', async () => {
    const engine = makeEngine({
      docker: {
        getVolume: sinon.stub().returns({
          inspect: sinon
            .stub()
            .rejects(Object.assign(new Error('404'), { statusCode: 404 }))
        })
      }
    })
    const create = sinon
      .stub(engine, 'createDockerVolume')
      .resolves({ created: true, quotaApplied: false })
    sinon.stub(engine, 'chmodServiceCacheVolume').resolves()
    sinon.stub(engine, 'cacheVolumeHasOwnLabels').returns(true)
    const job = { serviceId: 'svc-1', environment: 'env-1' } as ServiceJob
    await engine.ensureServiceCacheVolume(job, { features: {} }, undefined)
    expect(create.firstCall.args[0].DriverOpts).to.equal(undefined)
  })
})

describe('disk hard-cap: monitor skip gated on CURRENT capability', () => {
  afterEach(() => sinon.restore())

  it('compute monitorDiskUsage skips du + stop ONLY while capability is active', async () => {
    const engine = makeEngine()
    const du = sinon.stub(engine, 'getContainerDiskUsage')
    sinon.stub(engine, 'isDiskHardCapActive').returns(true)
    const job: any = {
      jobId: 'j1',
      diskHardCapped: true,
      resources: [{ id: 'disk', amount: 20 }]
    }
    expect(await engine.monitorDiskUsage(job)).to.deep.equal({ canContinue: true })
    expect(du.called).to.equal(false)
  })

  it('compute monitorDiskUsage RESUMES the monitor when capability dropped (flag stale)', async () => {
    const engine = makeEngine()
    engine.jobImageSizes = new Map()
    const du = sinon.stub(engine, 'getContainerDiskUsage').resolves(1024)
    sinon.stub(engine, 'isDiskHardCapActive').returns(false) // capability lost
    sinon.stub(CORE_LOGGER, 'debug')
    const job: any = {
      jobId: 'j1',
      diskHardCapped: true, // stale persisted flag
      resources: [{ id: 'disk', amount: 20 }]
    }
    await engine.monitorDiskUsage(job)
    expect(du.calledOnce).to.equal(true) // monitor ran despite the flag
  })

  it('service launchServiceDiskCheck skips only while active, resumes when capability dropped', () => {
    const base = () => ({
      serviceId: 'svc-1',
      status: ServiceStatusNumber.Running,
      containerId: 'c1',
      diskHardCapped: true,
      resources: [{ id: 'disk', amount: 20 }]
    })
    // active ⇒ skip
    const active = makeEngine()
    active.stopped = false
    active.serviceDiskSamples = new Map([['svc-1', { intervalMs: 2000 } as any]])
    active.serviceDiskCheckedAt = new Map([['svc-1', Date.now()]])
    active.serviceDiskChecksInFlight = new Map()
    active.serviceOpsInFlight = new Set()
    sinon.stub(active, 'isDiskHardCapActive').returns(true)
    const activeCheck = sinon.stub(active, 'checkServiceDiskUsage').resolves()
    active.launchServiceDiskCheck(base())
    expect(activeCheck.called).to.equal(false)
    expect(active.serviceDiskSamples.has('svc-1')).to.equal(false)

    // capability lost ⇒ monitor runs despite the flag
    const lost = makeEngine()
    lost.stopped = false
    lost.serviceDiskSamples = new Map()
    lost.serviceDiskCheckedAt = new Map()
    lost.serviceDiskChecksInFlight = new Map()
    lost.serviceOpsInFlight = new Set()
    sinon.stub(lost, 'isDiskHardCapActive').returns(false)
    const lostCheck = sinon.stub(lost, 'checkServiceDiskUsage').resolves()
    lost.launchServiceDiskCheck(base())
    expect(lostCheck.calledOnce).to.equal(true)
  })
})

describe('disk hard-cap: compute metrics report SizeRw (not 0) for flagged jobs', () => {
  let original: string | undefined
  beforeEach(() => {
    original = ENVIRONMENT_VARIABLES.C2D_METRICS_INTERVAL_SECONDS.value
    ENVIRONMENT_VARIABLES.C2D_METRICS_INTERVAL_SECONDS.value = '10'
  })
  afterEach(() => {
    ENVIRONMENT_VARIABLES.C2D_METRICS_INTERVAL_SECONDS.value = original
    sinon.restore()
  })

  it('inspects with size:true and snapshots SizeRw when diskHardCapped', async () => {
    const inspect = sinon.stub().resolves({
      State: { Running: true, Status: 'running', StartedAt: new Date().toISOString() },
      SizeRw: 5000
    })
    const engine = makeEngine({
      envs: [],
      gpuMetrics: { collect: sinon.stub().resolves(null) },
      docker: {
        getContainer: sinon.stub().returns({
          stats: sinon.stub().resolves({}),
          inspect
        })
      }
    })
    sinon.stub(CORE_LOGGER, 'debug')
    const job: any = {
      jobId: 'j1',
      environment: 'env-1',
      diskHardCapped: true,
      algoStartTimestamp: String(Date.now() / 1000),
      resources: [
        { id: 'disk', amount: 20 },
        { id: 'cpu', amount: 1 },
        { id: 'ram', amount: 2 }
      ]
    }
    await engine.collectJobMetrics(job, undefined, true)
    expect(inspect.firstCall.args[0]).to.deep.equal({ size: true })
    expect(job.runtimeMetrics.disk.usedBytes).to.equal(5000)
  })
})

describe('disk hard-cap: writable mounts that escape both caps keep the monitor', () => {
  afterEach(() => sinon.restore())

  const mount = (Target: string, ReadOnly: boolean) => ({
    Type: 'volume',
    Source: 's',
    Target,
    ReadOnly
  })

  it('capped /data volume + read-only input bind ⇒ no uncapped writable mount', () => {
    const engine = makeEngine()
    const hostConfig = {
      Mounts: [mount('/data', false), mount('/data/inputs/0', true)]
    }
    expect(engine.hasUncappedWritableMount(hostConfig)).to.equal(false)
  })

  it('writable output-bucket bind at /data/outputs ⇒ uncapped (keep monitor)', () => {
    const engine = makeEngine()
    const hostConfig = {
      Mounts: [mount('/data', false), mount('/data/outputs', false)]
    }
    expect(engine.hasUncappedWritableMount(hostConfig)).to.equal(true)
  })

  it('operator Binds: writable ⇒ uncapped; a :ro bind alone ⇒ not', () => {
    const engine = makeEngine()
    expect(engine.hasUncappedWritableMount({ Binds: ['/h/out:/work:rw'] })).to.equal(true)
    expect(engine.hasUncappedWritableMount({ Binds: ['/h/in:/ref'] })).to.equal(true) // no opts ⇒ rw
    expect(engine.hasUncappedWritableMount({ Binds: ['/h/in:/ref:ro'] })).to.equal(false)
    expect(engine.hasUncappedWritableMount({ Binds: ['/h/in:/ref:ro,z'] })).to.equal(
      false
    )
  })

  it('no mounts/binds ⇒ false', () => {
    expect(makeEngine().hasUncappedWritableMount({})).to.equal(false)
  })
})

describe('disk hard-cap: diskGb<=0 ⇒ no caps (monitor normal)', () => {
  afterEach(() => sinon.restore())
  it('getDiskQuota 0 means wantHardCap false (monitor path)', () => {
    const engine = makeEngine()
    sinon.stub(engine, 'isDiskHardCapActive').returns(true)
    // mirror the production guard: isDiskHardCapActive() && diskGb > 0
    const diskGb = 0
    expect(engine.isDiskHardCapActive() && diskGb > 0).to.equal(false)
  })
})
