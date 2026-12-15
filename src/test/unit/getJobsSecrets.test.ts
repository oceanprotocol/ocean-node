import { expect } from 'chai'
import sinon from 'sinon'
import { Readable } from 'stream'
import { GetJobsHandler } from '../../components/core/handler/getJobs.js'
import { streamToString } from '../../utils/util.js'

// Regression for the JOBS secret-leak fix: the node-wide, unauthenticated getJobs listing must
// never carry per-job ECIES secrets (output storage creds, encryptedDockerRegistryAuth,
// dataset/algorithm fileObject ciphertexts, algorithm envs / rawcode). A bespoke sanitizer used
// to spread the full DBComputeJob and strip only envs/rawcode; the handler now routes every job
// through omitDBComputeFieldsFromComputeJob. This test drives the handler end to end.
describe('GetJobsHandler never leaks per-job secrets', () => {
  const SECRETS = [
    's3-output-secret-key',
    'ZG9ja2VyOnJlZ2lzdHJ5OnNlY3JldA==', // encryptedDockerRegistryAuth
    'ENCRYPTED_DATASET_FILEOBJECT_CIPHERTEXT',
    'ENCRYPTED_ALGO_FILEOBJECT_CIPHERTEXT',
    'ALGO_ENV_SECRET',
    'import os; os.system("exfiltrate")' // algorithm.meta.rawcode
  ]

  function loadedJob(): any {
    return {
      jobId: 'job-1',
      owner: '0x00000000000000000000000000000000000000ab',
      did: 'did:op:dataset',
      agreementId: '0xagreement',
      status: 70,
      statusText: 'Job finished',
      // --- the secret-bearing fields that must be dropped ---
      output: { url: 's3://bucket', secretAccessKey: 's3-output-secret-key' },
      outputBucketId: 'bucket-123',
      encryptedDockerRegistryAuth: 'ZG9ja2VyOnJlZ2lzdHJ5OnNlY3JldA==',
      containerImage: 'private.registry/secret-image:latest',
      configlogURL: 'https://signed/config.log',
      outputsURL: 'https://signed/outputs',
      assets: [{ fileObject: 'ENCRYPTED_DATASET_FILEOBJECT_CIPHERTEXT' }],
      algorithm: {
        fileObject: 'ENCRYPTED_ALGO_FILEOBJECT_CIPHERTEXT',
        envs: { SECRET_TOKEN: 'ALGO_ENV_SECRET' },
        meta: { rawcode: 'import os; os.system("exfiltrate")' }
      }
    }
  }

  function makeNode(jobs: any[]): any {
    return {
      getDatabase: () =>
        Promise.resolve({ c2d: { getJobs: sinon.stub().resolves(jobs) } })
    }
  }

  afterEach(() => sinon.restore())

  it('drops every secret field from the response', async () => {
    const handler: any = new GetJobsHandler(makeNode([loadedJob()]))
    sinon
      .stub(handler, 'verifyParamsAndRateLimits')
      .resolves({ status: { httpStatus: 200 } })
    sinon.stub(handler, 'shouldDenyTaskHandling').returns(false)

    const response = await handler.handle({ command: 'getComputeJobs' })
    expect(response.status.httpStatus).to.equal(200)
    const body = await streamToString(response.stream as Readable)

    // not a single secret string survives anywhere in the serialized listing
    for (const secret of SECRETS) {
      expect(body, `leaked secret: ${secret}`).to.not.include(secret)
    }

    const [job] = JSON.parse(body)
    // public bookkeeping is still present
    expect(job.jobId).to.equal('job-1')
    expect(job.status).to.equal(70)
    // secret-bearing keys are gone entirely
    for (const key of [
      'output',
      'outputBucketId',
      'encryptedDockerRegistryAuth',
      'containerImage',
      'assets',
      'algorithm',
      'outputsURL',
      'configlogURL'
    ]) {
      expect(job, `key should be omitted: ${key}`).to.not.have.property(key)
    }
  })
})
