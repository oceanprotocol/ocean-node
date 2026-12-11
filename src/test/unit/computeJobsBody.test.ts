import { expect } from 'chai'
import { jobToBody } from '../../components/database/computeJobs.js'
import type { DBComputeJob } from '../../@types/C2D/C2D.js'

// jobToBody builds the unindexed body that both the SQL and Elasticsearch compute stores persist
// and then reconstruct a job from (…body). Any node-internal field a resumed job needs MUST be in
// it, or it is silently lost on restart / node-restart resume.
describe('computeJobs.jobToBody', () => {
  it('persists whole-bucket mounts and the output bucket so a resumed job can re-mount them', () => {
    const buckets = [
      { bucketId: 'a4ad237d-dfd8-404c-a5d6-b8fc3a1f66d3', mode: 'ro' as const },
      { bucketId: '6ce52db0-e35b-428f-abab-79d6aecf27c3', mode: 'rw' as const }
    ]
    const job = {
      jobId: 'job-1',
      buckets,
      outputBucketId: '11111111-2222-3333-4444-555555555555'
    } as unknown as DBComputeJob

    const body = jobToBody(job)
    // the restart/resume mount loop reads the persisted job.buckets — it must survive the round-trip
    expect(body.buckets).to.deep.equal(buckets)
    expect(body.outputBucketId).to.equal('11111111-2222-3333-4444-555555555555')
  })

  it('leaves buckets undefined when the job declared none (no spurious value)', () => {
    const body = jobToBody({ jobId: 'job-2' } as unknown as DBComputeJob)
    expect(body.buckets).to.equal(undefined)
  })
})
