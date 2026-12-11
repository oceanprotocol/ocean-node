import { expect } from 'chai'
import {
  applyProjectQuota,
  assertProjectTagMatches
} from '../../components/persistentStorage/quotaSupport.js'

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

// Guards the project-tag read-back that applyProjectQuota runs after tagging on BOTH ext4 and XFS.
// The failure it defends against: a quota tool (e.g. xfs_quota `project -s`) that prints an error
// yet exits 0, leaving the subtree untagged while the separate limit command succeeds. lsattr then
// reads back a project id that does not match the one applied, and verification must fail closed.
describe('quotaSupport.assertProjectTagMatches — project-tag read-back', () => {
  it('passes when the read-back project id matches the applied id', () => {
    expect(() =>
      assertProjectTagMatches('100001 --------------e---- /b', 100001, '/b')
    ).to.not.throw()
  })

  it('fails closed when the read-back id differs (tool exited 0 but mis-tagged)', () => {
    expect(() =>
      assertProjectTagMatches('0 -------------------- /b', 100001, '/b')
    ).to.throw(/expected project 100001/)
  })

  it('fails closed when no project id can be parsed (subtree left untagged)', () => {
    expect(() =>
      assertProjectTagMatches('-------------------- /b', 100001, '/b')
    ).to.throw(/got none/)
  })
})
