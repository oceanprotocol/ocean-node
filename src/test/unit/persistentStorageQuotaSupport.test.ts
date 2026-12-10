import { expect } from 'chai'
import { applyProjectQuota } from '../../components/persistentStorage/quotaSupport.js'

describe('quotaSupport.applyProjectQuota — XFS path guard', () => {
  it('rejects an XFS project path containing whitespace before invoking xfs_quota', async () => {
    let threw: Error | undefined
    try {
      // A space in the path would be split by `xfs_quota -c`, silently mis-tagging the subtree.
      // The guard must throw (fail closed) rather than exec xfs_quota with a truncated path.
      await applyProjectQuota('/srv/ocean storage', 100000, 1024 * 1024, 'xfs', '/srv')
    } catch (e: any) {
      threw = e
    }
    expect(threw, 'expected a rejection').to.be.instanceOf(Error)
    expect(threw!.message.toLowerCase()).to.contain('whitespace')
  })
})
