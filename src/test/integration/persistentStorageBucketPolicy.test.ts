import { expect } from 'chai'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { JsonRpcProvider, Signer } from 'ethers'

import { Database } from '../../components/database/index.js'
import { OceanNode } from '../../OceanNode.js'
import { PersistentStorageLocalFS } from '../../components/persistentStorage/PersistentStorageLocalFS.js'
import {
  bucketPolicyStopReason,
  jobBucketMounts
} from '../../components/c2d/bucketPolicy.js'
import {
  checkPersistentStorageQuotaSupport,
  setQuotaRuntimeSupport
} from '../../components/persistentStorage/quotaSupport.js'
import { KeyManager } from '../../components/KeyManager/index.js'
import { BlockchainRegistry } from '../../components/BlockchainRegistry/index.js'
import { Blockchain } from '../../utils/blockchain.js'
import { RPCS, SupportedNetwork } from '../../@types/blockchain.js'
import { DEVELOPMENT_CHAIN_ID } from '../../utils/address.js'
import {
  deployAndGetAccessListConfig,
  revokeAccessListMember
} from '../utils/contracts.js'
import { getConfiguration } from '../../utils/config.js'
import { OceanNodeConfig } from '../../@types/OceanNode.js'
import { ENVIRONMENT_VARIABLES } from '../../utils/constants.js'
import {
  DEFAULT_TEST_TIMEOUT,
  OverrideEnvConfig,
  TEST_ENV_CONFIG_FILE,
  buildEnvOverrideConfig,
  setupEnvironment,
  tearDownEnvironment
} from '../utils/utils.js'

// C10 running-time bucket-policy enforcement, integration-level. The engine re-checks each running
// job/service on its tick (bucketPolicyStopReason) and stops it when the bucket was QUARANTINED or
// the owner's on-chain ACL was REVOKED after start. The pure decision function is exercised here
// against REAL backends: a real on-chain access list (ACL revoke) and a real project-quota mount
// (quarantine). The stop DISPATCH it feeds (stopComputeJob / doStopService) is the existing,
// separately-tested path. The two describes are gated independently so each runs where its
// prerequisite exists (the chain in the normal integration job, a prjquota mount + root in the
// quota job) and skips otherwise.

describe('C10 bucket policy — on-chain ACL revocation', function () {
  this.timeout(DEFAULT_TEST_TIMEOUT)

  let previousConfiguration: OverrideEnvConfig[]
  let config: OceanNodeConfig
  let database: Database
  let oceanNode: OceanNode
  let ps: PersistentStorageLocalFS
  let provider: JsonRpcProvider
  let blockchain: Blockchain
  let listOwner: Signer // owns the access list → can burn (revoke)
  let accessList: any
  let ownerAddr: string // bucket owner (always allowed)
  let consumerAddr: string // non-owner, on the write list until revoked
  let bucketId: string
  let psRoot: string

  before(async function () {
    // Needs the local chain (ganache) + the AccessList contracts barge deploys. Skip cleanly when
    // the chain is unreachable (e.g. the quota-only CI job runs with no barge).
    try {
      provider = new JsonRpcProvider('http://127.0.0.1:8545')
      await provider.getNetwork()
    } catch {
      this.skip()
    }

    config = await getConfiguration(true)
    const rpcs: RPCS = config.supportedNetworks
    const chain: SupportedNetwork = rpcs[String(DEVELOPMENT_CHAIN_ID)]
    const keyManager = new KeyManager(config)
    const blockchains = new BlockchainRegistry(keyManager, config)
    blockchain = blockchains.getBlockchain(chain.chainId)

    const wallets = [
      (await provider.getSigner(0)) as Signer,
      (await provider.getSigner(1)) as Signer,
      (await provider.getSigner(2)) as Signer,
      (await provider.getSigner(3)) as Signer
    ]
    listOwner = await blockchain.getSigner()
    accessList = await deployAndGetAccessListConfig(listOwner, provider, wallets)
    if (!accessList) this.skip() // contracts not available on this chain

    previousConfiguration = await setupEnvironment(
      TEST_ENV_CONFIG_FILE,
      buildEnvOverrideConfig(
        [ENVIRONMENT_VARIABLES.PRIVATE_KEY],
        ['0xc594c6e5def4bab63ac29eed19a134c130388f74f019bc74b8f4389df2837a58']
      )
    )
    config = await getConfiguration(true)
    psRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocean-c10-acl-'))
    config.persistentStorage = {
      enabled: true,
      type: 'localfs',
      accessLists: [accessList],
      allowBucketSharing: true, // non-owners are checked against the list (else owner-only)
      options: { folder: psRoot }
    }
    database = await Database.init(config.dbConfig)
    oceanNode = await OceanNode.getInstance(
      config,
      database,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true
    )
    ps = oceanNode.getPersistentStorage() as PersistentStorageLocalFS

    ownerAddr = await wallets[0].getAddress() // bucket owner
    consumerAddr = await wallets[1].getAddress() // a different member, on the write list
    // bucket owned by wallets[0], with the deployed list as its WRITE access list
    const created = await ps.createNewBucket([], ownerAddr, 'c10-acl', [accessList])
    bucketId = created.bucketId
  })

  after(async () => {
    if (oceanNode) await oceanNode.tearDownAll()
    if (previousConfiguration) await tearDownEnvironment(previousConfiguration)
    if (psRoot) await fsp.rm(psRoot, { recursive: true, force: true }).catch(() => {})
  })

  it('allows a running rw mount while the consumer is on the write list (no stop)', async () => {
    const reason = await bucketPolicyStopReason(
      ps,
      new Map(),
      'svc-acl-allowed',
      consumerAddr,
      jobBucketMounts({ buckets: [{ bucketId, mode: 'rw' }] }),
      true
    )
    expect(reason).to.equal(null)
  })

  it('stops a running rw mount after the consumer is revoked on-chain', async () => {
    // revoke the consumer (burn their access-list token) → balanceOf 0 → no longer allowed
    await revokeAccessListMember(accessList['8996'][0], consumerAddr, listOwner)
    const reason = await bucketPolicyStopReason(
      ps,
      new Map(), // fresh throttle map so the on-chain re-check runs
      'svc-acl-revoked',
      consumerAddr,
      jobBucketMounts({ buckets: [{ bucketId, mode: 'rw' }] }),
      true
    )
    expect(reason, 'expected a stop reason after revocation').to.be.a('string')
    expect((reason as string).toLowerCase()).to.match(/revoked|access/)
  })

  it('never stops the bucket owner (owner always has access)', async () => {
    const reason = await bucketPolicyStopReason(
      ps,
      new Map(),
      'svc-acl-owner',
      ownerAddr,
      jobBucketMounts({ buckets: [{ bucketId, mode: 'rw' }] }),
      true
    )
    expect(reason).to.equal(null)
  })

  it('skips the on-chain re-check when checkAcl is false (compute path)', async () => {
    // consumer is revoked by now, but with checkAcl=false only the (empty) quarantine check runs
    const reason = await bucketPolicyStopReason(
      ps,
      new Map(),
      'svc-acl-noacl',
      consumerAddr,
      jobBucketMounts({ buckets: [{ bucketId, mode: 'rw' }] }),
      false
    )
    expect(reason).to.equal(null)
  })
})

describe('C10 bucket policy — quarantine (real project-quota mount)', function () {
  this.timeout(120_000)

  const mount = process.env.OCEAN_TEST_XFS_MOUNT || process.env.OCEAN_TEST_EXT4_MOUNT
  let database: Database
  let ps: PersistentStorageLocalFS
  let bucketId: string
  const ownerAddr = '0x0000000000000000000000000000000000000c10'

  before(async function () {
    if (!mount) this.skip() // no project-quota mount provided
    const bucketsFolder = path.join(mount as string, 'buckets')
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      await fsp.mkdir(bucketsFolder, { recursive: true })
    } catch {
      this.skip()
    }
    const support = await checkPersistentStorageQuotaSupport(bucketsFolder)
    if (!support.ok) this.skip() // not enforcing here (e.g. ext4 on WSL2, or no CAP_SYS_ADMIN)
    setQuotaRuntimeSupport(support)

    const config = await getConfiguration(true)
    database = await Database.init(config.dbConfig)
    // A node whose localfs storage is the project-quota mount, with a per-bucket cap set.
    const quotaNode = {
      getConfig: () => ({
        persistentStorage: {
          enabled: true,
          type: 'localfs',
          allowBucketSharing: true,
          maxBucketSizeBytes: 1024 * 1024,
          options: { folder: mount }
        }
      })
    } as unknown as OceanNode
    ps = new PersistentStorageLocalFS(quotaNode, database.buckets)

    const created = await ps.createNewBucket([], ownerAddr, 'c10-quarantine')
    bucketId = created.bucketId

    // Force a REAL quarantine: clear the "walk complete" marker so reconcile re-walks, then plant a
    // symlink where a subdirectory was. The privileged walk refuses to follow it (ext4 errors; XFS
    // skips → our code fails closed), applyBucketQuota fails, and reconcile quarantines the bucket —
    // the A6 → quarantine chain. A quarantined rw bucket is exactly what C10 must stop.
    const row = await ps.dbGetBucket(bucketId)
    expect(row?.projectId, 'bucket should have been project-tagged at creation').to.be.a(
      'number'
    )
    await ps.dbUpdateBucketQuota(bucketId, null, null, row!.projectId as number)
    const dir = path.join(mount as string, 'buckets', bucketId)
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await fsp.mkdir(path.join(dir, 'sub'))

    await fsp.rm(path.join(dir, 'sub'), { recursive: true, force: true })
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    await fsp.symlink(mount as string, path.join(dir, 'sub'))
    await ps.reconcileQuotas()
    expect(
      ps.getQuarantinedBuckets(),
      'reconcile should have quarantined the bucket'
    ).to.include(bucketId)
  })

  after(async () => {
    if (ps && bucketId) {
      await fsp
        .rm(path.join(mount as string, 'buckets', bucketId), {
          recursive: true,
          force: true
        })
        .catch(() => {})
    }
  })

  it('stops a running rw mount of a quarantined bucket', async () => {
    const reason = await bucketPolicyStopReason(
      ps,
      new Map(),
      'job-quarantine-rw',
      ownerAddr,
      jobBucketMounts({ buckets: [{ bucketId, mode: 'rw' }] }),
      false // quarantine check runs regardless of checkAcl
    )
    expect(reason, 'expected a stop reason for the quarantined rw mount').to.be.a(
      'string'
    )
    expect((reason as string).toLowerCase()).to.contain('quarantined')
  })

  it('does NOT stop a read-only mount of a quarantined bucket (ro never writes)', async () => {
    const reason = await bucketPolicyStopReason(
      ps,
      new Map(),
      'job-quarantine-ro',
      ownerAddr,
      jobBucketMounts({ buckets: [{ bucketId, mode: 'ro' }] }),
      false
    )
    expect(reason).to.equal(null)
  })
})
