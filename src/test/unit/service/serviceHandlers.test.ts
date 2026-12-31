import { assert, expect } from 'chai'
import { Readable } from 'stream'
import sinon from 'sinon'
import { getAddress } from 'ethers'
import { streamToObject } from '../../../utils/util.js'
import { PROTOCOL_COMMANDS, JobType } from '../../../utils/constants.js'
import { ServiceStatusNumber, ServiceJob } from '../../../@types/C2D/ServiceOnDemand.js'
import { ServiceGetTemplatesHandler } from '../../../components/core/service/getTemplates.js'
import { ServiceGetStatusHandler } from '../../../components/core/service/getStatus.js'
import { GetServicesHandler } from '../../../components/core/service/getServices.js'
import { ServiceStartHandler } from '../../../components/core/service/startService.js'
import { ServiceStopHandler } from '../../../components/core/service/stopService.js'
import { ServiceExtendHandler } from '../../../components/core/service/extendService.js'
import { ServiceRestartHandler } from '../../../components/core/service/restartService.js'
import { ServiceGetStreamableLogsHandler } from '../../../components/core/service/getStreamableLogs.js'
import { SubsidyGateError } from '../../../components/core/utils/subsidyProviders.js'
import { PersistentStorageAccessDeniedError } from '../../../components/persistentStorage/PersistentStorageFactory.js'
import { SECURE_TLS_UNAVAILABLE_MESSAGE } from '../../../components/c2d/serviceTls.js'
import { HostPortUnavailableError } from '../../../components/core/service/utils.js'

// Checksummed (EIP-55): commands are canonicalized on ingress, so this is the form handlers
// see and forward, whatever casing the caller sent (see the lowercase-address test below).
const OWNER = '0x0000000000000000000000000000000000000aBc'

function makeJob(overrides: Partial<ServiceJob> = {}): ServiceJob {
  return {
    serviceId: 'svc-1',
    clusterHash: 'hash-1',
    environment: 'env-1',
    owner: OWNER,
    image: 'img',
    tag: 'latest',
    containerImage: 'img:latest',
    containerId: 'c1',
    networkId: 'n1',
    status: ServiceStatusNumber.Running,
    statusText: 'Running',
    dateCreated: new Date(0).toISOString(),
    expiresAt: Date.now() + 3600_000,
    duration: 3600,
    exposedPorts: [8888],
    endpoints: [{ containerPort: 8888, hostPort: 31000, url: 'http://localhost:31000' }],
    userData: 'ENCRYPTED',
    resources: [{ id: 'cpu', amount: 2 }],
    payment: {
      chainId: 8996,
      token: '0xtoken',
      lockTx: '0xl',
      claimTx: '0xc',
      cancelTx: '',
      cost: 5
    },
    ...overrides
  }
}

const TEMPLATE = {
  id: 'jupyter-cpu',
  image: 'quay.io/jupyter/datascience-notebook',
  tag: 'latest',
  exposedPorts: [8888]
}

// createServiceJob(..., metadata, outputBucketId, requestedHostPorts, secureTls)
const START_METADATA_ARG = 15
const START_BUCKET_ARG = 16
const START_SECURE_TLS_ARG = 18
// restartService(..., metadata, newExposedPorts, newRequestedHostPorts, secureTls)
const RESTART_SECURE_TLS_ARG = 13

interface FakeOpts {
  serviceEnabled?: boolean
  // per-env service cap; omitted → the env inherits the daemon's 86400
  maxServiceDuration?: number
  // per-env service floor; omitted → the env has none (no minJobDuration on the fake env)
  minServiceDuration?: number
  serviceJobInDb?: ServiceJob | null
  secureTls?: boolean // env.features.secureTls; off by default
  tlsConfigured?: boolean // engine.serviceTlsConfigured(); defaults to secureTls
  cost?: number | null
  envId?: string
  streamableLogs?: Readable | null
}

function buildFakes(opts: FakeOpts = {}) {
  const env: any = {
    id: opts.envId ?? 'env-1',
    features: {
      computeJobs: true,
      services: opts.serviceEnabled !== false,
      ...(opts.secureTls ? { secureTls: true } : {})
    },
    resources: [{ id: 'cpu', kind: 'fungible', total: 8, min: 1, max: 8 }],
    ...(opts.maxServiceDuration === undefined
      ? {}
      : { maxServiceDuration: opts.maxServiceDuration }),
    ...(opts.minServiceDuration === undefined
      ? {}
      : { minServiceDuration: opts.minServiceDuration })
  }

  const escrow = {
    createLock: sinon.stub().resolves('0xlock'),
    claimLock: sinon.stub().resolves('0xclaim'),
    cancelExpiredLock: sinon.stub().resolves('0xcancel'),
    waitForTransaction: sinon.stub().resolves(undefined),
    getMinLockTime: sinon.stub().returns(3600),
    // the SERVICE_START handler's fail-fast funds pre-check — plentiful by default
    getUserAvailableFunds: sinon.stub().resolves(1_000_000n),
    getPaymentAmountInWei: sinon.stub().resolves(10n)
  }

  const engine: any = {
    db: {
      getServiceJob: sinon
        .stub()
        .resolves(
          opts.serviceJobInDb === undefined
            ? []
            : opts.serviceJobInDb
              ? [opts.serviceJobInDb]
              : []
        ),
      updateServiceJob: sinon.stub().resolves(1),
      // SERVICE_LIST: the engine's cluster-scoped resource-holding set
      getRunningServiceJobs: sinon
        .stub()
        .resolves(opts.serviceJobInDb ? [opts.serviceJobInDb] : [])
    },
    escrow,
    getComputeEnvironments: sinon.stub().resolves([env]),
    serviceTlsConfigured: sinon.stub().returns(opts.tlsConfigured ?? !!opts.secureTls),
    // hash must match makeJob's clusterHash: handlers resolve the owning engine by it
    getC2DConfig: sinon.stub().returns({
      hash: 'hash-1',
      connection: { serviceOnDemand: { maxDurationSeconds: 86400 } }
    }),
    // Mirrors C2DEngine.getMaxServiceDuration by deriving from getC2DConfig, so a test that
    // re-stubs the cluster's serviceOnDemand block still steers the duration checks.
    // Mirrors C2DEngine.getMinServiceDuration — the daemon floor, 0 unless a test sets one.
    getMinServiceDuration: sinon
      .stub()
      .callsFake(
        () => engine.getC2DConfig().connection?.serviceOnDemand?.minDurationSeconds ?? 0
      ),
    getMaxServiceDuration: sinon
      .stub()
      .callsFake(
        () =>
          engine.getC2DConfig().connection?.serviceOnDemand?.maxDurationSeconds ?? 86400
      ),
    calculateResourcesCost: sinon
      .stub()
      .returns(opts.cost === undefined ? 10 : opts.cost),
    checkAndFillMissingResources: sinon
      .stub()
      .callsFake((r: any) => Promise.resolve(r ?? [])),
    checkIfResourcesAreAvailable: sinon.stub().resolves(undefined),
    getEnvPricesForToken: sinon.stub().returns([{ id: 'cpu', price: 1 }]),
    // Async start: the handler only persists a Starting record and returns; the escrow +
    // image + container work is done later by processServiceStart (driven by the cron).
    createServiceJob: sinon.stub().callsFake(() =>
      Promise.resolve(
        makeJob({
          status: ServiceStatusNumber.Starting,
          statusText: 'Starting',
          containerId: '',
          networkId: '',
          endpoints: []
        })
      )
    ),
    stopService: sinon
      .stub()
      .callsFake(() => Promise.resolve(makeJob({ status: ServiceStatusNumber.Stopped }))),
    restartService: sinon
      .stub()
      .callsFake(() =>
        Promise.resolve(
          makeJob({ containerId: 'c2', status: ServiceStatusNumber.Running })
        )
      ),
    getServiceStatus: sinon
      .stub()
      .resolves(opts.serviceJobInDb ? [opts.serviceJobInDb] : []),
    getServiceStreamableLogs: sinon
      .stub()
      .resolves(
        opts.streamableLogs === undefined
          ? Readable.from(['hello logs'])
          : opts.streamableLogs
      ),
    // handlers (SERVICE_EXTEND) serialize read-mutate-write flows through this; the
    // fake just runs the callback (the real engine wraps it in the lifecycle lock)
    runExclusive: sinon.stub().callsFake((_id: string, fn: () => Promise<any>) => fn())
  }

  const engines: any = {
    getAllEngines: () => [engine],
    getC2DByEnvId: sinon.stub().resolves(engine),
    getC2DByHash: sinon.stub().resolves(engine),
    fetchServiceTemplates: sinon.stub().resolves([{ ...TEMPLATE }])
  }

  // Valid by default; override validateBucket/assertConsumerAllowedForBucket to fail it.
  const persistentStorage: any = {
    validateBucket: sinon.stub(),
    assertConsumerAllowedForBucket: sinon.stub().resolves(undefined),
    // Output bucket is mounted rw, so validateOutputBucket also gates it on payment state;
    // writable by default (override to reject unpaid/expired buckets).
    assertBucketWritable: sinon.stub().resolves(undefined)
  }

  const node: any = {
    isInMaintenance: () => false,
    getRequestMap: () => new Map(),
    getConfig: (): any => ({
      rateLimit: undefined as number | undefined,
      serviceTemplatesPath: undefined as string | undefined
    }),
    getC2DEngines: () => engines,
    getKeyManager: () => ({
      decrypt: (d: Uint8Array) => Promise.resolve(Buffer.from(d))
    }),
    getAuth: () => ({
      validateAuthenticationOrToken: ({ address }: any) =>
        Promise.resolve({ valid: true, address })
    }),
    getPersistentStorage: () => persistentStorage
  }

  return { node, engine, engines, escrow, env, persistentStorage }
}

function body(response: any): Promise<any> {
  return streamToObject(response.stream as Readable)
}

describe('Service handlers', () => {
  afterEach(() => sinon.restore())

  describe('ServiceGetTemplatesHandler', () => {
    it('returns templates from fetchServiceTemplates (200)', async () => {
      const { node, engines } = buildFakes()
      const res = await new ServiceGetTemplatesHandler(node).handle({
        command: PROTOCOL_COMMANDS.SERVICE_GET_TEMPLATES
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      const templates = await body(res)
      expect(templates).to.have.length(1)
      expect(engines.fetchServiceTemplates.calledOnce).to.equal(true)
    })
  })

  describe('ServiceGetStatusHandler', () => {
    it('400 when consumerAddress is missing', async () => {
      const { node } = buildFakes()
      const res = await new ServiceGetStatusHandler(node).handle({
        command: PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
        serviceId: 'svc-1'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('401 when the signature/token is invalid', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      node.getAuth = () => ({
        validateAuthenticationOrToken: () =>
          Promise.resolve({ valid: false, error: 'bad signature' })
      })
      const res = await new ServiceGetStatusHandler(node).handle({
        command: PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
        consumerAddress: OWNER,
        nonce: '1',
        signature: '0xbad',
        serviceId: 'svc-1'
      } as any)
      expect(res.status.httpStatus).to.equal(401)
    })

    it('401 when an auth token belongs to a different address than the one claimed', async () => {
      // An auth token authenticates whoever it was ISSUED to. Claiming someone else's
      // consumerAddress while presenting your own token must not read their services.
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      node.getAuth = () => ({
        validateAuthenticationOrToken: () =>
          Promise.resolve({
            valid: true,
            address: '0x000000000000000000000000000000000000dEaD'
          })
      })
      const res = await new ServiceGetStatusHandler(node).handle({
        command: PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
        consumerAddress: OWNER,
        authorization: 'Bearer someone-elses-token',
        serviceId: 'svc-1'
      } as any)
      expect(res.status.httpStatus).to.equal(401)
    })

    it('returns jobs by serviceId with userData stripped (authenticated)', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceGetStatusHandler(node).handle({
        command: PROTOCOL_COMMANDS.SERVICE_GET_STATUS,
        consumerAddress: OWNER,
        nonce: '1',
        signature: '0xsig',
        serviceId: 'svc-1'
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      const jobs = await body(res)
      expect(jobs).to.have.length(1)
      expect(jobs[0]).to.not.have.property('userData')
      expect(jobs[0].serviceId).to.equal('svc-1')
    })
  })

  describe('ServiceStopHandler', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_STOP,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig',
      serviceId: 'svc-1'
    }

    it('400 when service not found', async () => {
      const { node } = buildFakes({ serviceJobInDb: null })
      const res = await new ServiceStopHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('401 when caller is not the owner', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob({ owner: '0xsomeoneelse' }) })
      const res = await new ServiceStopHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(401)
    })

    it('200 and calls engine.stopService on success', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceStopHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.stopService.calledOnce).to.equal(true)
      const jobs = await body(res)
      expect(jobs[0].status).to.equal(ServiceStatusNumber.Stopped)
      expect(jobs[0]).to.not.have.property('userData')
    })

    it('accepts a non-checksummed consumerAddress and queries with the canonical form', async () => {
      // An address is an identity KEY here (the `owner` filter on the job lookup), so a
      // lowercase address must not read as "service not found".
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceStopHandler(node).handle({
        ...baseTask,
        consumerAddress: OWNER.toLowerCase()
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.stopService.calledOnce).to.equal(true)
      expect(engine.db.getServiceJob.firstCall.args[1]).to.equal(OWNER)
    })
  })

  describe('ServiceRestartHandler', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_RESTART,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig',
      serviceId: 'svc-1'
    }

    it('400 when not found', async () => {
      const { node } = buildFakes({ serviceJobInDb: null })
      const res = await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('401 when not owner', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob({ owner: '0xother' }) })
      const res = await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(401)
    })

    it('400 when restarting an expired service', async () => {
      const { node } = buildFakes({
        serviceJobInDb: makeJob({ status: ServiceStatusNumber.Expired })
      })
      const res = await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('200 and calls engine.restartService on success', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
      const jobs = await body(res)
      expect(jobs[0].containerId).to.equal('c2')
      expect(jobs[0]).to.not.have.property('userData')
    })

    // engine.restartService arg order:
    // (serviceId, owner, image, tag, checksum, dockerfile, additionalDockerFiles,
    //  userData, dockerCmd, dockerEntrypoint)
    it('RESPEC: forwards the full image spec (image+tag) + cmd/entrypoint to engine.restartService', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'myrepo/app',
        tag: 'v2',
        dockerCmd: ['python', 'new_script.py'],
        dockerEntrypoint: ['/bin/new-entrypoint']
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
      const callArgs = engine.restartService.firstCall.args
      expect(callArgs[0]).to.equal('svc-1')
      expect(callArgs[1]).to.equal(OWNER)
      expect(callArgs[2]).to.equal('myrepo/app') // image
      expect(callArgs[3]).to.equal('v2') // tag
      expect(callArgs[8]).to.deep.equal(['python', 'new_script.py']) // dockerCmd
      expect(callArgs[9]).to.deep.equal(['/bin/new-entrypoint']) // dockerEntrypoint
    })

    it('REUSE: no container params → every spec field forwarded as undefined so the engine reuses the stored spec', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
      const callArgs = engine.restartService.firstCall.args
      expect(callArgs[2]).to.equal(undefined) // image
      expect(callArgs[3]).to.equal(undefined) // tag
      expect(callArgs[7]).to.equal(undefined) // userData
      expect(callArgs[8]).to.equal(undefined) // dockerCmd
      expect(callArgs[9]).to.equal(undefined) // dockerEntrypoint
    })

    it('forwards new metadata to engine.restartService (arg 10), independent of RESPEC', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const metadata = { run: 'v2' }
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        metadata
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      // metadata alone must NOT force RESPEC (no image required)
      expect(engine.restartService.firstCall.args[10]).to.deep.equal(metadata)
    })

    it('400 fail-fast when metadata exceeds 1 KB, without calling engine.restartService', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        metadata: { blob: 'x'.repeat(1100) }
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(String(res.status.error)).to.contain('Invalid metadata')
      expect(engine.restartService.called).to.equal(false)
    })

    it('400 when metadata is malformed (array / non-scalar value), without calling engine.restartService', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      for (const bad of [['a', 'b'], { nested: { x: 1 } }, 42]) {
        const res = await new ServiceRestartHandler(node).handle({
          ...baseTask,
          metadata: bad
        } as any)
        expect(res.status.httpStatus).to.equal(400)
        expect(String(res.status.error)).to.contain('Invalid metadata')
      }
      expect(engine.restartService.called).to.equal(false)
    })

    it('forwards a port change (args 11/12) independent of RESPEC — no image required', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        ports: [{ containerPort: 8888, hostPort: 31002 }]
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
      const callArgs = engine.restartService.firstCall.args
      expect(callArgs[2]).to.equal(undefined) // image NOT required for a port change
      expect(callArgs[11]).to.deep.equal([8888]) // newExposedPorts
      expect(callArgs[12]).to.deep.equal({ '8888': 31002 }) // newRequestedHostPorts
    })

    it('REUSE (no ports) → ports args forwarded as undefined so the engine keeps current ports', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
      const callArgs = engine.restartService.firstCall.args
      expect(callArgs[11]).to.equal(undefined) // newExposedPorts
      expect(callArgs[12]).to.equal(undefined) // newRequestedHostPorts
    })

    it('400 on a malformed ports spec (duplicate containerPort), without calling the engine', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        ports: [{ containerPort: 8888 }, { containerPort: 8888 }]
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(engine.restartService.called).to.equal(false)
    })

    it('400 on a duplicate hostPort across entries, without calling the engine', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        ports: [
          { containerPort: 80, hostPort: 31000 },
          { containerPort: 81, hostPort: 31000 }
        ]
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(engine.restartService.called).to.equal(false)
    })

    it('400 when ports exceeds the per-command cap, without calling the engine', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        ports: Array.from({ length: 65 }, (_, i) => ({ containerPort: 10000 + i }))
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(engine.restartService.called).to.equal(false)
    })

    it('400 (client error) when the engine rejects an unavailable requested host port', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      // A port held by a DIFFERENT running service: the engine throws before any teardown and
      // the running service is left untouched. This must map to 400, not 500.
      engine.restartService.rejects(
        new HostPortUnavailableError('host port 31000 is not free')
      )
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        ports: [{ containerPort: 80, hostPort: 31000 }]
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(String(res.status.error)).to.contain('not free')
    })

    it('400 RESPEC without image — a lone dockerCmd is a partial change, which is rejected', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        dockerCmd: ['python', 'x.py']
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(engine.restartService.called).to.equal(false)
    })

    it('400 RESPEC without image — a lone tag is rejected', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        tag: 'v2'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 RESPEC without image — a lone userData is rejected', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        userData: 'ENCRYPTED'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 RESPEC with more than one image mode (tag + checksum)', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'myrepo/app',
        tag: 'v2',
        checksum: 'sha256:deadbeef'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('403 RESPEC dockerfile when the environment forbids image builds', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'myrepo/app',
        dockerfile: 'FROM nginx'
      } as any)
      expect(res.status.httpStatus).to.equal(403)
      expect(engine.restartService.called).to.equal(false)
    })

    it('200 RESPEC dockerfile when allowImageBuild is enabled — forwards the dockerfile', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      engine.getC2DConfig.returns({
        hash: 'hash-1',
        connection: {
          serviceOnDemand: { maxDurationSeconds: 86400, allowImageBuild: true }
        }
      })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'myrepo/app',
        dockerfile: 'FROM nginx'
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
      const callArgs = engine.restartService.firstCall.args
      expect(callArgs[5]).to.equal('FROM nginx') // dockerfile
    })

    // Image gate must look at CLAIMED extension sponsors too: a service can start UNSUBSIDIZED
    // and later be extended WITH subsidy, so a restart runs on that extended (subsidized) window.
    const SUBSIDY = getAddress('0x1111111111111111111111111111111111111111')
    const extendedSubsidizedJob = () =>
      makeJob({
        image: 'allowed/app',
        tag: '1.0',
        payment: {
          chainId: 8996,
          token: '0xtoken',
          lockTx: '0xl',
          claimTx: '0xc',
          cancelTx: '',
          cost: 5
          // NOTE: no subsidyProviders on the start payment — the service started unsubsidized.
        },
        extendPayments: [
          {
            chainId: 8996,
            token: '0xtoken',
            lockTx: '0xel',
            claimTx: '0xec', // claimed → the subsidy was actually applied
            cancelTx: '',
            cost: 5,
            subsidyProviders: [SUBSIDY]
          }
        ]
      } as any)

    it('403 RESPEC into a non-allowed image when only a CLAIMED extension was subsidized', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: extendedSubsidizedJob() })
      node.getConfig = () => ({
        subsidyProviderAllowedImages: { [SUBSIDY]: ['allowed/app:1.0'] }
      })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'miner/xmrig',
        tag: 'v1'
      } as any)
      expect(res.status.httpStatus).to.equal(403)
      expect(engine.restartService.called).to.equal(false)
    })

    it('200 RESPEC into the allowed image with a CLAIMED subsidized extension', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: extendedSubsidizedJob() })
      node.getConfig = () => ({
        subsidyProviderAllowedImages: { [SUBSIDY]: ['allowed/app:1.0'] }
      })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'allowed/app',
        tag: '1.0'
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
    })

    it('200 RESPEC into a non-allowed image when the extension subsidy was CANCELLED (not applied)', async () => {
      const job = extendedSubsidizedJob()
      job.extendPayments[0].claimTx = ''
      job.extendPayments[0].cancelTx = '0xcancel' // refunded → no subsidy applied
      const { node, engine } = buildFakes({ serviceJobInDb: job })
      node.getConfig = () => ({
        subsidyProviderAllowedImages: { [SUBSIDY]: ['allowed/app:1.0'] }
      })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'miner/xmrig',
        tag: 'v1'
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
    })

    describe('secureTls', () => {
      it('400 when the env has no TLS', async () => {
        const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
        const res = await new ServiceRestartHandler(node).handle({
          ...baseTask,
          secureTls: [8888]
        } as any)
        expect(res.status.httpStatus).to.equal(400)
        expect(String(res.status.error)).to.contain('TLS is not available')
        expect(engine.restartService.called).to.equal(false)
      })

      it('omitted list on a node whose config lost TLS: restarts plain ([])', async () => {
        const { node, engine } = buildFakes({
          serviceJobInDb: makeJob({ secureTls: [8888] })
        })
        const res = await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
        expect(res.status.httpStatus).to.equal(200)
        expect(
          engine.restartService.firstCall.args.at(RESTART_SECURE_TLS_ARG)
        ).to.deep.equal([])
      })

      it('omitted list while Caddy is not synced yet keeps the stored list', async () => {
        const { node, engine } = buildFakes({
          serviceJobInDb: makeJob({ secureTls: [8888] }),
          tlsConfigured: true
        })
        const res = await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
        expect(res.status.httpStatus).to.equal(200)
        expect(engine.restartService.firstCall.args.at(RESTART_SECURE_TLS_ARG)).to.equal(
          undefined
        )
      })

      it('forwards a valid list', async () => {
        const { node, engine } = buildFakes({
          serviceJobInDb: makeJob(),
          secureTls: true
        })
        const list = [8888]
        const res = await new ServiceRestartHandler(node).handle({
          ...baseTask,
          secureTls: list
        } as any)
        expect(res.status.httpStatus).to.equal(200)
        expect(
          engine.restartService.firstCall.args.at(RESTART_SECURE_TLS_ARG)
        ).to.deep.equal(list)
      })

      it('checks the list against the new "ports"', async () => {
        const { node, engine } = buildFakes({
          serviceJobInDb: makeJob(),
          secureTls: true
        })
        const res = await new ServiceRestartHandler(node).handle({
          ...baseTask,
          ports: [{ containerPort: 9000 }],
          secureTls: [9000]
        } as any)
        expect(res.status.httpStatus).to.equal(200)
        expect(
          engine.restartService.firstCall.args.at(RESTART_SECURE_TLS_ARG)
        ).to.deep.equal([9000])
      })
    })

    it('maps the engine backstop SubsidyGateError to 403 (not 500)', async () => {
      // The engine re-runs the subsidy gate on the fresh row under the lock and throws
      // SubsidyGateError on a disallowed RESPEC (the concurrent-extend race). The handler must
      // surface that as 403, like the pre-lock fast-fail, not a generic 500.
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      engine.restartService.rejects(new SubsidyGateError('nope'))
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'allowed/app',
        tag: '1.0'
      } as any)
      expect(res.status.httpStatus).to.equal(403)
    })
  })

  describe('ServiceExtendHandler', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_EXTEND,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig',
      serviceId: 'svc-1',
      additionalDuration: 3600,
      payment: { chainId: 8996, token: '0xtoken' }
    }

    it('400 when not found', async () => {
      const { node } = buildFakes({ serviceJobInDb: null })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 when additionalDuration is not strictly positive', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      for (const additionalDuration of [0, -1, -3600]) {
        const res = await new ServiceExtendHandler(node).handle({
          ...baseTask,
          additionalDuration
        } as any)
        expect(
          res.status.httpStatus,
          `additionalDuration=${additionalDuration}`
        ).to.equal(400)
      }
    })

    it('401 when not owner', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob({ owner: '0xother' }) })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(401)
    })

    it('400 while the start payment is in flight (Locking / Claiming)', async () => {
      for (const [status, statusText] of [
        [ServiceStatusNumber.Locking, 'Locking'],
        [ServiceStatusNumber.Claiming, 'Claiming']
      ] as const) {
        const { node, escrow } = buildFakes({
          serviceJobInDb: makeJob({ status, statusText })
        })
        const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
        expect(res.status.httpStatus, statusText).to.equal(400)
        expect(String(res.status.error)).to.contain('payment is in progress')
        // no second escrow flow may be opened alongside the start's own
        expect(escrow.createLock.called, statusText).to.equal(false)
      }
    })

    it('400 when service is Expired', async () => {
      const { node, escrow } = buildFakes({
        serviceJobInDb: makeJob({
          status: ServiceStatusNumber.Expired,
          statusText: 'Expired'
        })
      })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(String(res.status.error)).to.contain('expired')
      // rejected before any escrow work
      expect(escrow.createLock.called).to.equal(false)
    })

    it('400 when expiresAt has already passed, whatever the status says', async () => {
      // the expiry sweep is a cron job, so a de-facto expired service can still carry a
      // live status for a while — extend must reject it on expiresAt alone
      for (const status of [
        ServiceStatusNumber.Running,
        ServiceStatusNumber.Stopped,
        ServiceStatusNumber.DiskQuotaExceeded
      ]) {
        const { node, escrow } = buildFakes({
          serviceJobInDb: makeJob({ status, expiresAt: Date.now() - 1000 })
        })
        const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
        expect(res.status.httpStatus, `status=${status}`).to.equal(400)
        expect(String(res.status.error)).to.contain('expired')
        expect(escrow.createLock.called, `status=${status}`).to.equal(false)
      }
    })

    it('200 for every other state', async () => {
      for (const status of [
        ServiceStatusNumber.Starting,
        ServiceStatusNumber.PullImage,
        ServiceStatusNumber.BuildImage,
        ServiceStatusNumber.PullImageFailed,
        ServiceStatusNumber.BuildImageFailed,
        ServiceStatusNumber.VulnerableImage,
        ServiceStatusNumber.Running,
        ServiceStatusNumber.Restarting,
        ServiceStatusNumber.Stopping,
        ServiceStatusNumber.Stopped,
        ServiceStatusNumber.DiskQuotaExceeded,
        ServiceStatusNumber.Error
      ]) {
        const job = makeJob({ status })
        const before = job.expiresAt
        const { node } = buildFakes({ serviceJobInDb: job })
        const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
        expect(
          res.status.httpStatus,
          `status=${status}: ${res.status?.error ?? ''}`
        ).to.equal(200)
        const out = await body(res)
        expect(out[0].expiresAt, `status=${status}`).to.equal(before + 3600 * 1000)
      }
    })

    it('400 when extension exceeds maxDurationSeconds', async () => {
      const { node } = buildFakes({
        serviceJobInDb: makeJob({ expiresAt: Date.now() + 86000 * 1000 })
      })
      const res = await new ServiceExtendHandler(node).handle({
        ...baseTask,
        additionalDuration: 10000
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it("400 when the extension is below the env's own minServiceDuration", async () => {
      const { node, engine } = buildFakes({
        minServiceDuration: 600,
        serviceJobInDb: makeJob({ expiresAt: Date.now() + 500 * 1000 })
      })
      const res = await new ServiceExtendHandler(node).handle({
        ...baseTask,
        additionalDuration: 100
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      // Rejected outright, never priced — a short top-up must not be billed at the full floor.
      expect(engine.calculateResourcesCost.called).to.equal(false)
    })

    it('prices an extension by its actual duration, never rounded up to the floor', async () => {
      const { node, engine } = buildFakes({
        minServiceDuration: 600,
        serviceJobInDb: makeJob({ expiresAt: Date.now() + 500 * 1000 })
      })
      await new ServiceExtendHandler(node).handle({
        ...baseTask,
        additionalDuration: 900
      } as any)
      const { args } = engine.calculateResourcesCost.firstCall
      expect(args[4]).to.equal(900) // the duration actually priced
      expect(args[5]).to.equal(600) // floor passed, but 900 > 600 so it cannot inflate
    })

    it("400 when the extension exceeds the env's own maxServiceDuration", async () => {
      // ~500 s left + 400 s = 900 s: inside the daemon's 86400, outside the env's 600.
      const { node } = buildFakes({
        maxServiceDuration: 600,
        serviceJobInDb: makeJob({ expiresAt: Date.now() + 500 * 1000 })
      })
      const res = await new ServiceExtendHandler(node).handle({
        ...baseTask,
        additionalDuration: 400
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('402 when escrow lock fails', async () => {
      const { node, escrow } = buildFakes({ serviceJobInDb: makeJob() })
      escrow.createLock.resolves(null)
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(402)
    })

    it('402 and cancels lock when claim fails', async () => {
      const { node, escrow } = buildFakes({ serviceJobInDb: makeJob() })
      escrow.claimLock.resolves(null)
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(402)
      expect(escrow.cancelExpiredLock.calledOnce).to.equal(true)
    })

    it('403 without touching escrow when the owner lost access to the output bucket', async () => {
      // e.g. bucket sharing was turned off after the start, and the bucket is someone else's
      const { node, escrow, persistentStorage } = buildFakes({
        serviceJobInDb: makeJob({ outputBucketId: 'bucket-42' })
      })
      persistentStorage.assertConsumerAllowedForBucket.rejects(
        new PersistentStorageAccessDeniedError()
      )
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(403)
      expect(
        persistentStorage.assertConsumerAllowedForBucket.calledOnceWith(
          OWNER,
          'bucket-42'
        )
      ).to.equal(true)
      expect(escrow.createLock.called, 'no payment for a refused extension').to.equal(
        false
      )
    })

    it('skips the bucket check for a service without an output bucket', async () => {
      const { node, persistentStorage } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(persistentStorage.assertConsumerAllowedForBucket.called).to.equal(false)
    })

    it('200, advances expiresAt and records an extendPayment', async () => {
      const job = makeJob()
      const before = job.expiresAt
      const { node, engine, escrow } = buildFakes({ serviceJobInDb: job })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(escrow.createLock.calledOnce).to.equal(true)
      expect(escrow.claimLock.calledOnce).to.equal(true)
      // service-extend settles as a SERVICE job; jobType is the 7th positional arg
      expect(escrow.claimLock.firstCall.args[6]).to.equal(JobType.SERVICE)
      // createLock must carry the same jobType and the SAME subsidy-provider list as the claim
      // (lock & claim must agree so a sponsored lock settles from the same providers).
      expect(escrow.createLock.firstCall.args[6]).to.equal(JobType.SERVICE)
      expect(escrow.createLock.firstCall.args[7]).to.deep.equal(
        escrow.claimLock.firstCall.args[7]
      )
      // two writes: the durable intent (before claim) + the finalized extension
      expect(engine.db.updateServiceJob.calledTwice).to.equal(true)
      const out = await body(res)
      expect(out[0].expiresAt).to.equal(before + 3600 * 1000)
      expect(out[0].extendPayments).to.have.length(1)
      expect(out[0].extendPayments[0].claimTx).to.equal('0xclaim')
      expect(out[0]).to.not.have.property('userData')
    })

    it('auto-refunds an unresolved extension intent from a previous crash, then proceeds', async () => {
      const job = makeJob({
        extendPayments: [
          // lockTx set, neither claimTx nor cancelTx — a crash between claim and write
          {
            chainId: 8996,
            token: '0xtoken',
            lockTx: '0xoldlock',
            claimTx: '',
            cancelTx: '',
            cost: 5
          }
        ]
      })
      const { node, escrow } = buildFakes({ serviceJobInDb: job })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      // the stale lock was refunded before charging again
      expect(escrow.cancelExpiredLock.calledOnce).to.equal(true)
      const out = await body(res)
      expect(out[0].extendPayments).to.have.length(2)
      expect(out[0].extendPayments[0].cancelTx).to.equal('0xcancel')
      expect(out[0].extendPayments[1].claimTx).to.equal('0xclaim')
    })

    it('402 and refunds the lock when the intent cannot be persisted (no unrecorded charge)', async () => {
      const { node, escrow, engine } = buildFakes({ serviceJobInDb: makeJob() })
      // first write in the flow is the durable intent — make it fail
      engine.db.updateServiceJob.onFirstCall().rejects(new Error('db down'))
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(402)
      expect(String(res.status.error)).to.contain('refunded')
      // the mined lock was compensated, and the claim was never attempted
      expect(escrow.cancelExpiredLock.calledOnce).to.equal(true)
      expect(escrow.claimLock.called).to.equal(false)
    })

    it('409 when the intent cannot be persisted AND the lock refund fails (stranded funds)', async () => {
      const { node, escrow, engine } = buildFakes({ serviceJobInDb: makeJob() })
      engine.db.updateServiceJob.onFirstCall().rejects(new Error('db down'))
      escrow.cancelExpiredLock.rejects(new Error('rpc down'))
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(409)
      expect(String(res.status.error)).to.contain('could not be refunded')
      expect(escrow.claimLock.called).to.equal(false)
    })

    it('409 when an unresolved extension intent cannot be refunded (no double charge)', async () => {
      const job = makeJob({
        extendPayments: [
          {
            chainId: 8996,
            token: '0xtoken',
            lockTx: '0xoldlock',
            claimTx: '',
            cancelTx: '',
            cost: 5
          }
        ]
      })
      const { node, escrow } = buildFakes({ serviceJobInDb: job })
      escrow.cancelExpiredLock.rejects(new Error('lock already claimed'))
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(409)
      // no new charge may be attempted while the old intent is unresolved
      expect(escrow.createLock.called).to.equal(false)
      expect(escrow.claimLock.called).to.equal(false)
    })

    // ESCROW_EMPTY_TX: a zero-cost extension skips the on-chain lock/claim — createLock and
    // claimLock return the 0xempty sentinel (as the real Escrow does for wei==0).
    it('records the 0xempty sentinel for a zero-cost extension without any on-chain tx', async () => {
      const job = makeJob()
      const { node, escrow } = buildFakes({ serviceJobInDb: job, cost: 0 })
      escrow.createLock.resolves('0xempty')
      escrow.claimLock.resolves('0xempty')
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      const out = await body(res)
      expect(out[0].extendPayments).to.have.length(1)
      expect(out[0].extendPayments[0].lockTx).to.equal('0xempty')
      expect(out[0].extendPayments[0].claimTx).to.equal('0xempty')
      // the handler must forward the lock's sentinel into claimLock (9th arg, index 8) — that is
      // what makes the real Escrow.claimLock short-circuit instead of looking up a non-existent lock
      expect(escrow.claimLock.firstCall.args[8]).to.equal('0xempty')
      // nothing was locked on-chain, so nothing is ever cancelled
      expect(escrow.cancelExpiredLock.called).to.equal(false)
    })

    // Regression for the bug this feature introduced: an unresolved intent whose lock was the
    // 0xempty sentinel must be resolved WITHOUT an on-chain cancel (which would 409 forever),
    // then the new extension proceeds.
    it('resolves an unresolved 0xempty extension intent without an on-chain cancel, then proceeds', async () => {
      const job = makeJob({
        extendPayments: [
          {
            chainId: 8996,
            token: '0xtoken',
            lockTx: '0xempty',
            claimTx: '',
            cancelTx: '',
            cost: 0
          }
        ]
      })
      const { node, escrow } = buildFakes({ serviceJobInDb: job })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      // the sentinel intent is resolved in-place, never cancelled on-chain
      expect(escrow.cancelExpiredLock.called).to.equal(false)
      const out = await body(res)
      expect(out[0].extendPayments).to.have.length(2)
      expect(out[0].extendPayments[0].cancelTx).to.equal('0xempty')
      expect(out[0].extendPayments[1].claimTx).to.equal('0xclaim')
    })
  })

  describe('GetServicesHandler (SERVICE_LIST)', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_LIST,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig'
    }

    it('400 when consumerAddress is missing', async () => {
      const { node } = buildFakes()
      const { consumerAddress, ...noAddress } = baseTask
      const res = await new GetServicesHandler(node).handle({ ...noAddress } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 on an unknown status number or an unparseable fromTimestamp', async () => {
      const { node } = buildFakes()
      const badStatus = await new GetServicesHandler(node).handle({
        ...baseTask,
        status: 1234
      } as any)
      expect(badStatus.status.httpStatus).to.equal(400)
      const badTs = await new GetServicesHandler(node).handle({
        ...baseTask,
        fromTimestamp: 'not-a-date'
      } as any)
      expect(badTs.status.httpStatus).to.equal(400)
    })

    it('200 default: the node-wide resource-holding set (any owner), listing-sanitized', async () => {
      // a service owned by SOMEONE ELSE must be listed too — SERVICE_LIST is not
      // owner-scoped like SERVICE_GET_STATUS
      const job = makeJob({
        owner: '0xsomeoneelse',
        status: ServiceStatusNumber.Stopped,
        dockerCmd: ['secret', '--key=abc'],
        dockerEntrypoint: ['/entry.sh'],
        dockerfile: 'FROM x\nENV SECRET=1'
      })
      const { node, engine } = buildFakes({ serviceJobInDb: job })
      const res = await new GetServicesHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      // the engine is queried for ITS cluster's resource-holding set
      expect(engine.db.getRunningServiceJobs.calledWith('hash-1')).to.equal(true)
      const out = await body(res)
      expect(out).to.have.length(1)
      expect(out[0].serviceId).to.equal(job.serviceId)
      expect(out[0].owner).to.equal('0xsomeoneelse')
      expect(out[0].status).to.equal(ServiceStatusNumber.Stopped)
      // listing-grade sanitization: no env blob, no CMD/ENTRYPOINT, no Dockerfile
      expect(out[0]).to.not.have.property('userData')
      expect(out[0]).to.not.have.property('dockerCmd')
      expect(out[0]).to.not.have.property('dockerEntrypoint')
      expect(out[0]).to.not.have.property('dockerfile')
      // identity/resource fields survive
      expect(out[0].resources).to.deep.equal(job.resources)
      expect(out[0].endpoints).to.deep.equal(job.endpoints)
    })

    it('status filter: returns only that status (incl. Expired, outside the resource set)', async () => {
      const expired = makeJob({ status: ServiceStatusNumber.Expired })
      const { node, engine } = buildFakes({ serviceJobInDb: expired })
      const res = await new GetServicesHandler(node).handle({
        ...baseTask,
        status: ServiceStatusNumber.Expired
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      // status-explicit listing reads ALL jobs, not the resource-holding query
      expect(engine.db.getRunningServiceJobs.called).to.equal(false)
      const out = await body(res)
      expect(out).to.have.length(1)
      expect(out[0].status).to.equal(ServiceStatusNumber.Expired)

      // a status nothing matches → empty list
      const none = await new GetServicesHandler(node).handle({
        ...baseTask,
        status: ServiceStatusNumber.Running
      } as any)
      expect(await body(none)).to.deep.equal([])
    })

    it('includeAllStatuses: returns every status; fromTimestamp narrows by creation date', async () => {
      const job = makeJob({
        status: ServiceStatusNumber.Expired,
        dateCreated: new Date('2026-01-15T00:00:00Z').toISOString()
      })
      const { node } = buildFakes({ serviceJobInDb: job })
      const all = await new GetServicesHandler(node).handle({
        ...baseTask,
        includeAllStatuses: true
      } as any)
      expect(await body(all)).to.have.length(1)

      // created before the cutoff → filtered out (ISO form)
      const afterIso = await new GetServicesHandler(node).handle({
        ...baseTask,
        includeAllStatuses: true,
        fromTimestamp: '2026-02-01T00:00:00Z'
      } as any)
      expect(await body(afterIso)).to.deep.equal([])

      // created after the cutoff → kept (Unix-seconds form)
      const beforeUnix = await new GetServicesHandler(node).handle({
        ...baseTask,
        includeAllStatuses: true,
        fromTimestamp: String(
          Math.floor(new Date('2026-01-01T00:00:00Z').getTime() / 1000)
        )
      } as any)
      expect(await body(beforeUnix)).to.have.length(1)
    })

    it('200 with an empty list when nothing holds resources', async () => {
      const { node } = buildFakes({ serviceJobInDb: null })
      const res = await new GetServicesHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      const out = await body(res)
      expect(out).to.deep.equal([])
    })

    it('400 on an updatedSince that is unparseable, empty, or overflows', async () => {
      const { node } = buildFakes()
      // an explicit empty string and an overflowing digit-only value (→ Infinity) must
      // be rejected, not fall through to an unfiltered all-statuses dump
      for (const updatedSince of ['not-a-date', '', '9'.repeat(400)]) {
        const res = await new GetServicesHandler(node).handle({
          ...baseTask,
          updatedSince
        } as any)
        expect(
          res.status.httpStatus,
          `updatedSince=${JSON.stringify(updatedSince)}`
        ).to.equal(400)
      }
    })

    it('updatedSince: returns every status changed at/after the cursor, from the all-jobs read', async () => {
      // realistic epoch-ms so parseFromTimestamp treats the values as ms, not seconds
      const base = 1_700_000_000_000
      const older = makeJob({
        serviceId: 'svc-old',
        status: ServiceStatusNumber.Running,
        updatedAt: base
      })
      const failed = makeJob({
        serviceId: 'svc-fail',
        status: ServiceStatusNumber.PullImageFailed,
        updatedAt: base + 5000
      })
      const expired = makeJob({
        serviceId: 'svc-exp',
        status: ServiceStatusNumber.Expired,
        updatedAt: base + 6000
      })
      const { node, engine } = buildFakes()
      engine.db.getServiceJob.resolves([older, failed, expired])

      const res = await new GetServicesHandler(node).handle({
        ...baseTask,
        updatedSince: String(base + 3000)
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      // incremental read uses the all-jobs path, not the resource-holding query
      expect(engine.db.getServiceJob.called).to.equal(true)
      expect(engine.db.getRunningServiceJobs.called).to.equal(false)

      const out = await body(res)
      const ids = out.map((s: any) => s.serviceId)
      // older is before the cursor → excluded; both changed-since are returned,
      // proving all statuses (incl. the resource-set-hidden PullImageFailed/Expired) pass
      expect(ids).to.have.members(['svc-fail', 'svc-exp'])
      expect(ids).to.not.include('svc-old')
    })

    it('updatedSince: a record with no updatedAt is treated as 0 and excluded once the cursor advances', async () => {
      const legacy = makeJob({ serviceId: 'svc-legacy', updatedAt: undefined })
      const { node, engine } = buildFakes()
      engine.db.getServiceJob.resolves([legacy])
      const res = await new GetServicesHandler(node).handle({
        ...baseTask,
        updatedSince: String(1_700_000_000_000)
      } as any)
      expect(await body(res)).to.deep.equal([])
    })
  })

  describe('ServiceStartHandler', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_START,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig',
      environment: 'env-1',
      image: 'nginx',
      tag: 'alpine',
      exposedPorts: [80],
      dockerCmd: ['nginx', '-g', 'daemon off;'],
      dockerEntrypoint: ['/docker-entrypoint.sh'],
      duration: 3600,
      payment: { chainId: 8996, token: '0xtoken' }
    }

    it('400 when consumerAddress is not a valid address', async () => {
      const { node } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        consumerAddress: 'not-an-address'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 when environment is unknown (getC2DByEnvId throws)', async () => {
      const { node, engines } = buildFakes()
      engines.getC2DByEnvId.rejects(new Error('not found'))
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 with a clear message when the escrow cannot cover the cost (fail fast)', async () => {
      const { node, engine } = buildFakes()
      engine.escrow.getUserAvailableFunds.resolves(0n)
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(String(res.status.error)).to.contain('Insufficient escrow funds')
      // no job record may be created for a start that was refused upfront
      expect(engine.createServiceJob.called).to.equal(false)
    })

    it('skips the escrow funds pre-check for a sponsored request (zero-deposit SoD)', async () => {
      const { node, engine } = buildFakes()
      engine.escrow.getUserAvailableFunds.resolves(0n) // payer has nothing available…
      // …but the request names a subsidy provider → sponsored → the funds pre-check is skipped,
      // so the start is NOT refused for insufficient funds (parity with the compute createLock
      // stopgap; the contract settles the real payer portion authoritatively).
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        subsidyProviders: ['0x1111111111111111111111111111111111111111']
      } as any)
      expect(String(res.status.error || '')).to.not.contain('Insufficient escrow funds')
    })

    it('the funds pre-check is best-effort: an RPC failure does not block the start', async () => {
      const { node, engine } = buildFakes()
      engine.escrow.getUserAvailableFunds.rejects(new Error('rpc down'))
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.createServiceJob.calledOnce).to.equal(true)
    })

    it('403 when services are disabled on the environment', async () => {
      const { node } = buildFakes({ serviceEnabled: false })
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(403)
    })

    describe('secureTls', () => {
      const tlsTask = { ...baseTask, exposedPorts: [8188] }

      it('400 with the rejection message when the env has no TLS', async () => {
        const { node, engine } = buildFakes()
        const res = await new ServiceStartHandler(node).handle({
          ...tlsTask,
          secureTls: [8188]
        } as any)
        expect(res.status.httpStatus).to.equal(400)
        expect(String(res.status.error)).to.contain(SECURE_TLS_UNAVAILABLE_MESSAGE)
        expect(engine.createServiceJob.called).to.equal(false)
      })

      it('passes the list to createServiceJob', async () => {
        const { node, engine } = buildFakes({ secureTls: true })
        const list = [8188]
        const res = await new ServiceStartHandler(node).handle({
          ...tlsTask,
          secureTls: list
        } as any)
        expect(res.status.httpStatus).to.equal(200)
        expect(
          engine.createServiceJob.firstCall.args.at(START_SECURE_TLS_ARG)
        ).to.deep.equal(list)
      })

      it('accepts a port given only in "ports"', async () => {
        const { node, engine } = buildFakes({ secureTls: true })
        const res = await new ServiceStartHandler(node).handle({
          ...baseTask,
          exposedPorts: undefined,
          ports: [{ containerPort: 8188 }],
          secureTls: [8188]
        } as any)
        expect(res.status.httpStatus).to.equal(200)
        expect(
          engine.createServiceJob.firstCall.args.at(START_SECURE_TLS_ARG)
        ).to.deep.equal([8188])
      })
    })

    // createServiceJob arg order (see compute_engine_docker.createServiceJob):
    // (env, image, tag, checksum, dockerfile, addFiles, cmd, entrypoint, exposedPorts[8],
    //  resources, duration, owner, payment, serviceId, userData, metadata, outputBucketId,
    //  requestedHostPorts[17], secureTls[18])
    it('400 when "ports" has a duplicate containerPort, without creating a job', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        exposedPorts: undefined,
        ports: [{ containerPort: 8080 }, { containerPort: 8080 }]
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(engine.createServiceJob.called).to.equal(false)
    })

    it('400 when a pinned host port is outside hostPortRange, without creating a job', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        exposedPorts: undefined,
        ports: [{ containerPort: 8080, hostPort: 100 }] // default range [30000,32767]
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(String(res.status.error)).to.contain('range')
      expect(engine.createServiceJob.called).to.equal(false)
    })

    it('400 when "ports" exceeds the per-command cap, without creating a job', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        exposedPorts: undefined,
        ports: Array.from({ length: 65 }, (_, i) => ({ containerPort: 10000 + i }))
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(engine.createServiceJob.called).to.equal(false)
    })

    it('400 when legacy "exposedPorts" exceeds the per-command cap, without creating a job', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        exposedPorts: Array.from({ length: 65 }, (_, i) => 10000 + i)
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(engine.createServiceJob.called).to.equal(false)
    })

    it('forwards a pinned host port to createServiceJob (exposedPorts arg 8, requestedHostPorts arg 17)', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        exposedPorts: undefined,
        ports: [{ containerPort: 80, hostPort: 30777 }]
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.createServiceJob.calledOnce).to.equal(true)
      const callArgs = engine.createServiceJob.firstCall.args
      expect(callArgs[8]).to.deep.equal([80]) // exposedPorts (container ports)
      expect(callArgs[17]).to.deep.equal({ '80': 30777 }) // requestedHostPorts
    })

    it('legacy exposedPorts forwards container ports with no requestedHostPorts (arg 17 undefined)', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      const callArgs = engine.createServiceJob.firstCall.args
      expect(callArgs[8]).to.deep.equal([80])
      expect(callArgs[17]).to.equal(undefined)
    })

    describe('disk amount', () => {
      const withDiskEnv = () => {
        const fakes = buildFakes()
        fakes.env.resources.push({ id: 'disk', kind: 'fungible', total: 100, min: 0 })
        return fakes
      }

      it('400 when the env has disk and the service omits it (fills to min 0)', async () => {
        const { node, engine } = withDiskEnv()
        const res = await new ServiceStartHandler(node).handle({
          ...baseTask,
          resources: [{ id: 'cpu', amount: 2 }]
        } as any)
        expect(res.status.httpStatus).to.equal(400)
        expect(String(res.status.error)).to.contain('disk amount greater than 0')
        expect(engine.createServiceJob.called).to.equal(false)
      })

      it('400 when the service asks for disk 0', async () => {
        const { node, engine } = withDiskEnv()
        const res = await new ServiceStartHandler(node).handle({
          ...baseTask,
          resources: [
            { id: 'cpu', amount: 2 },
            { id: 'disk', amount: 0 }
          ]
        } as any)
        expect(res.status.httpStatus).to.equal(400)
        expect(engine.createServiceJob.called).to.equal(false)
      })

      it('200 with a positive disk amount', async () => {
        const { node, engine } = withDiskEnv()
        const res = await new ServiceStartHandler(node).handle({
          ...baseTask,
          resources: [
            { id: 'cpu', amount: 2 },
            { id: 'disk', amount: 10 }
          ]
        } as any)
        expect(res.status.httpStatus).to.equal(200)
        expect(engine.createServiceJob.calledOnce).to.equal(true)
      })
    })

    it('400 when image is missing', async () => {
      const { node } = buildFakes()
      const { image, ...noImage } = baseTask
      const res = await new ServiceStartHandler(node).handle({ ...noImage } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 when more than one image mode is set (tag + dockerfile)', async () => {
      const { node } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        dockerfile: 'FROM nginx:alpine'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('400 when duration exceeds maxDurationSeconds', async () => {
      const { node } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        duration: 999999
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it("400 when duration is below the env's own minServiceDuration", async () => {
      const { node } = buildFakes({ minServiceDuration: 600 })
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        duration: 300
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it("200 when duration exactly meets the env's own minServiceDuration", async () => {
      const { node } = buildFakes({ minServiceDuration: 600 })
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        duration: 600
      } as any)
      expect(res.status.httpStatus).to.equal(200)
    })

    it('prices a service against its own floor, not the compute-job one', async () => {
      const { node, engine } = buildFakes({ minServiceDuration: 600 })
      await new ServiceStartHandler(node).handle({ ...baseTask, duration: 900 } as any)
      // 6th arg is the billing floor override handed to calculateResourcesCost.
      expect(engine.calculateResourcesCost.firstCall.args[5]).to.equal(600)
    })

    it("400 when duration exceeds the env's own maxServiceDuration", async () => {
      // Well under the daemon's 86400, so only the tighter per-env cap can reject this.
      const { node } = buildFakes({ maxServiceDuration: 600 })
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        duration: 1200
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it("200 when duration is within the env's own maxServiceDuration", async () => {
      const { node } = buildFakes({ maxServiceDuration: 600 })
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        duration: 600
      } as any)
      expect(res.status.httpStatus).to.equal(200)
    })

    it('400 when no pricing for the token (cost null)', async () => {
      const { node } = buildFakes({ cost: null })
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('200 returns immediately with a Starting job and does NOT run escrow synchronously', async () => {
      const { node, engine, escrow } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      const out = await body(res)
      // The response is the freshly-persisted Starting record — escrow + container come later.
      expect(out[0].status).to.equal(ServiceStatusNumber.Starting)
      expect(out[0].endpoints).to.deep.equal([])
      expect(out[0]).to.not.have.property('userData')
      // Escrow now runs in the background pipeline, not in the request path.
      expect(escrow.createLock.called).to.equal(false)
      expect(escrow.claimLock.called).to.equal(false)
      // The handler must not invoke the background pipeline itself.
      expect(engine.processServiceStart).to.equal(undefined)
    })

    it('200 happy path: calls createServiceJob with env/image/dockerCmd/dockerEntrypoint, strips userData', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      assert(engine.createServiceJob.calledOnce, 'createServiceJob should be called')
      const { args } = engine.createServiceJob.firstCall
      // signature: (environment, image, tag, checksum, dockerfile, additionalDockerFiles,
      //             dockerCmd, dockerEntrypoint, exposedPorts, resources, duration, owner,
      //             payment, serviceId, userData)
      expect(args[0]).to.equal('env-1')
      expect(args[1]).to.equal('nginx')
      expect(args[6]).to.deep.equal(['nginx', '-g', 'daemon off;'])
      expect(args[7]).to.deep.equal(['/docker-entrypoint.sh'])
      // payment carries the server-side cost but no tx hashes yet (filled in by the pipeline).
      const payment = args[12]
      expect(payment.cost).to.equal(10)
      expect(payment.lockTx).to.equal('')
      expect(payment.claimTx).to.equal('')
      const out = await body(res)
      expect(out[0]).to.not.have.property('userData')
    })

    it('forwards outputBucketId to createServiceJob', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        outputBucketId: 'bucket-42'
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.createServiceJob.lastCall.args.at(START_BUCKET_ARG)).to.equal(
        'bucket-42'
      )
    })

    it('forwards user metadata to createServiceJob (before outputBucketId)', async () => {
      const { node, engine } = buildFakes()
      const metadata = { run: 'experiment-7', attempt: 2, dryRun: false }
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        metadata
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.createServiceJob.firstCall.args.at(START_METADATA_ARG)).to.deep.equal(
        metadata
      )
    })

    it('400 fail-fast when metadata exceeds 1 KB, before any job is created', async () => {
      const { node, engine } = buildFakes()
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        metadata: { blob: 'x'.repeat(1100) }
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(String(res.status.error)).to.contain('Invalid metadata')
      expect(engine.createServiceJob.called).to.equal(false)
    })

    it('400 when metadata is malformed (array / nested object / non-scalar value), before any job is created', async () => {
      const { node, engine } = buildFakes()
      for (const bad of [['x'], { nested: { a: 1 } }, { arr: [1, 2] }, 'a-string']) {
        const res = await new ServiceStartHandler(node).handle({
          ...baseTask,
          metadata: bad
        } as any)
        expect(res.status.httpStatus).to.equal(400)
        expect(String(res.status.error)).to.contain('Invalid metadata')
      }
      expect(engine.createServiceJob.called).to.equal(false)
    })

    it('400 with a clear message when outputBucketId is invalid, and no job record is created (fail fast)', async () => {
      const { node, engine, persistentStorage } = buildFakes()
      persistentStorage.validateBucket.throws(new Error('bucket not found'))
      const res = await new ServiceStartHandler(node).handle({
        ...baseTask,
        outputBucketId: 'bad-bucket'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
      expect(String(res.status.error)).to.contain('bucket not found')
      // no job record may be created for a start that was refused upfront (see startService.ts)
      expect(engine.createServiceJob.called).to.equal(false)
    })
  })

  describe('ServiceGetStreamableLogsHandler', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_GET_STREAMABLE_LOGS,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig',
      serviceId: 'svc-1'
    }

    it('400 when serviceId is missing', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      const { serviceId, ...noServiceId } = baseTask
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...noServiceId
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('401 when the signature/token is invalid', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      node.getAuth = () => ({
        validateAuthenticationOrToken: () =>
          Promise.resolve({ valid: false, error: 'bad signature' })
      })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask
      } as any)
      expect(res.status.httpStatus).to.equal(401)
    })

    it('400 when service not found', async () => {
      const { node } = buildFakes({ serviceJobInDb: null })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('401 when caller is not the owner', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob({ owner: '0xsomeoneelse' }) })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask
      } as any)
      expect(res.status.httpStatus).to.equal(401)
    })

    it('404 when the engine has no stream to return (no container, no saved logs)', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob(), streamableLogs: null })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask
      } as any)
      expect(res.status.httpStatus).to.equal(404)
      expect(res.status.error).to.contain('no container and no saved logs')
    })

    it('200 and returns the engine stream on success', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.getServiceStreamableLogs.calledOnceWith('svc-1', OWNER)).to.equal(
        true
      )
      const chunks: Buffer[] = []
      for await (const chunk of res.stream as Readable) {
        chunks.push(Buffer.from(chunk))
      }
      expect(Buffer.concat(chunks).toString()).to.equal('hello logs')
    })

    it('200 when service is in Error status (crashed container logs still fetchable)', async () => {
      const { node, engine } = buildFakes({
        serviceJobInDb: makeJob({ status: ServiceStatusNumber.Error })
      })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.getServiceStreamableLogs.calledOnce).to.equal(true)
    })

    it('400 when since has an invalid format', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask,
        since: 'not-a-valid-since'
      } as any)
      expect(res.status.httpStatus).to.equal(400)
    })

    it('200 and passes an absolute since timestamp straight through', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask,
        since: '1735689600'
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.getServiceStreamableLogs.firstCall.args).to.deep.equal([
        'svc-1',
        OWNER,
        1735689600
      ])
    })

    it('200 and converts a relative since duration to a timestamp', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() })
      const before = Math.floor(Date.now() / 1000) - 3600
      const res = await new ServiceGetStreamableLogsHandler(node).handle({
        ...baseTask,
        since: '1h'
      } as any)
      const after = Math.floor(Date.now() / 1000) - 3600
      expect(res.status.httpStatus).to.equal(200)
      const since = engine.getServiceStreamableLogs.firstCall.args[2]
      expect(since).to.be.within(before, after)
    })
  })
})

// The SUBSIDY_PROVIDER_ALLOWED_IMAGES gate, exercised through the real service handlers: the
// filtered (kept) list must be what reaches createLock/claimLock, and a RESPEC restart into a
// non-allowed image on a subsidized service must be rejected (403).
describe('Service handlers — SUBSIDY_PROVIDER_ALLOWED_IMAGES gate', () => {
  afterEach(() => sinon.restore())

  // makeJob's image/tag is img:latest. P is a subsidy provider address (checksummed on ingress).
  const P = getAddress('0x1111111111111111111111111111111111111111')
  const JOB_IMAGE_REF = 'img:latest'
  const OTHER_IMAGE_REF = 'other/image:9'

  // Replace node.getConfig with one that also carries the image allowlist map.
  function withAllowedImages(node: any, map: Record<string, string[]> | null) {
    node.getConfig = (): any => ({
      rateLimit: undefined,
      serviceTemplatesPath: undefined,
      subsidyProviderAllowedImages: map
    })
  }

  describe('ServiceExtendHandler forwarding', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_EXTEND,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig',
      serviceId: 'svc-1',
      additionalDuration: 3600,
      payment: { chainId: 8996, token: '0xtoken' },
      // user-supplied subsidy provider; survives resolveUserSubsidyProviders (filter off)
      subsidyProviders: [P]
    }

    it('keeps a provider whose allowed image matches the running service → createLock/claimLock get [P]', async () => {
      const { node, escrow } = buildFakes({ serviceJobInDb: makeJob() })
      withAllowedImages(node, { [P]: [JOB_IMAGE_REF] })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      // 8th positional arg (index 7) is the subsidy-provider list on both calls
      expect(escrow.createLock.firstCall.args[7]).to.deep.equal([P])
      expect(escrow.claimLock.firstCall.args[7]).to.deep.equal([P])
    })

    it('drops a provider whose allowed image does NOT match → createLock/claimLock get []', async () => {
      const { node, escrow } = buildFakes({ serviceJobInDb: makeJob() })
      withAllowedImages(node, { [P]: [OTHER_IMAGE_REF] })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(escrow.createLock.firstCall.args[7]).to.deep.equal([])
      expect(escrow.claimLock.firstCall.args[7]).to.deep.equal([])
    })

    it('records the dropped provider on the extend payment (observability)', async () => {
      const { node } = buildFakes({ serviceJobInDb: makeJob() })
      withAllowedImages(node, { [P]: [OTHER_IMAGE_REF] })
      const res = await new ServiceExtendHandler(node).handle({ ...baseTask } as any)
      const out = await body(res)
      expect(out[0].extendPayments).to.have.length(1)
      expect(out[0].extendPayments[0].droppedSubsidies).to.deep.equal([P])
    })
  })

  describe('ServiceRestartHandler reject-only gate', () => {
    const baseTask = {
      command: PROTOCOL_COMMANDS.SERVICE_RESTART,
      consumerAddress: OWNER,
      nonce: '1',
      signature: '0xsig',
      serviceId: 'svc-1'
    }

    // A subsidized service job (its start payment names provider P).
    const subsidizedJob = () =>
      makeJob({
        payment: {
          chainId: 8996,
          token: '0xtoken',
          lockTx: '0xl',
          claimTx: '0xc',
          cancelTx: '',
          cost: 5,
          subsidyProviders: [P]
        }
      })

    it('403 RESPEC into a non-allowed image on a subsidized service', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: subsidizedJob() })
      withAllowedImages(node, { [P]: [JOB_IMAGE_REF] }) // only img:latest allowed
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'evil/miner',
        tag: 'latest'
      } as any)
      expect(res.status.httpStatus).to.equal(403)
      expect(String(res.status.error)).to.contain('start a new service')
      expect(engine.restartService.called).to.equal(false)
    })

    it('403 RESPEC into the allowed image but with a custom entrypoint', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: subsidizedJob() })
      withAllowedImages(node, { [P]: [JOB_IMAGE_REF] })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'img',
        // tag omitted → resolves to img:latest (allowed), but the entrypoint override disqualifies
        dockerEntrypoint: ['/bin/sh', '-c', 'miner']
      } as any)
      expect(res.status.httpStatus).to.equal(403)
      expect(engine.restartService.called).to.equal(false)
    })

    it('200 RESPEC into the allowed image with no custom entrypoint/cmd', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: subsidizedJob() })
      withAllowedImages(node, { [P]: [JOB_IMAGE_REF] })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'img' // → img:latest, allowed
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
    })

    it('200 REUSE restart (no image) on a subsidized service is unaffected', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: subsidizedJob() })
      withAllowedImages(node, { [P]: [OTHER_IMAGE_REF] }) // would drop P on RESPEC, but this is REUSE
      const res = await new ServiceRestartHandler(node).handle({ ...baseTask } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
    })

    it('200 RESPEC into a non-allowed image on an UNSUBSIDIZED service (gate does not apply)', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: makeJob() }) // no subsidyProviders
      withAllowedImages(node, { [P]: [JOB_IMAGE_REF] })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'evil/miner',
        tag: 'latest'
      } as any)
      expect(res.status.httpStatus).to.equal(200)
      expect(engine.restartService.calledOnce).to.equal(true)
    })

    it('403 RESPEC into the allowed image with ONLY a dockerCmd override (no entrypoint)', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: subsidizedJob() })
      withAllowedImages(node, { [P]: [JOB_IMAGE_REF] })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'img',
        dockerCmd: ['miner']
      } as any)
      expect(res.status.httpStatus).to.equal(403)
      expect(engine.restartService.called).to.equal(false)
    })

    it('403 RESPEC via a user dockerfile on a subsidized service (C1: never a trusted image)', async () => {
      const { node, engine } = buildFakes({ serviceJobInDb: subsidizedJob() })
      withAllowedImages(node, { [P]: [JOB_IMAGE_REF] })
      const res = await new ServiceRestartHandler(node).handle({
        ...baseTask,
        image: 'img',
        dockerfile: 'FROM img\nRUN miner'
      } as any)
      expect(res.status.httpStatus).to.equal(403)
      expect(engine.restartService.called).to.equal(false)
    })
  })
})
