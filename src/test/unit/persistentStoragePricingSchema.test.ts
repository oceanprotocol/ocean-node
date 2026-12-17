import { expect } from 'chai'
import { PersistentStorageConfigSchema } from '../../utils/config/schemas.js'

// Config-validation tests for the paid-pack extensions: price-0 (free) packs and per-pack
// accessList gating, plus the two safety superRefines added with them.
describe('persistentStorage pricing schema — free + access-gated packs', () => {
  const TOKEN = '0x0000000000000000000000000000000000000001'
  const LIST = '0x00000000000000000000000000000000000000aa'

  const base = (pricing: any, extra: Record<string, unknown> = {}) => ({
    enabled: true,
    type: 'localfs',
    options: { folder: '/tmp/ps' },
    pricing,
    ...extra
  })

  const group = (packs: any[]) => ({ packs: { '8996': [{ feeToken: TOKEN, packs }] } })

  it('accepts a priced pack, a GATED free pack, and a string "0" price', () => {
    // maxBucketsPerOwner is set because the string-"0" pack is a PUBLIC free pack (the DoS guard
    // requires a finite cap for those; a separate test covers the guard itself).
    const res = PersistentStorageConfigSchema.safeParse(
      base(
        group([
          { id: 'p10', sizeGB: 10, durationDays: 30, price: 9 },
          {
            id: 'friends-free',
            sizeGB: 1,
            durationDays: 30,
            price: 0,
            accessList: [{ '8996': [LIST] }]
          },
          { id: 'coerce', sizeGB: 2, durationDays: 7, price: '0' }
        ]),
        { maxBucketsPerOwner: 10 }
      )
    )
    expect(res.success, JSON.stringify((res as any).error?.issues)).to.equal(true)
  })

  it('accepts a PUBLIC free pack when maxBucketsPerOwner > 0', () => {
    const res = PersistentStorageConfigSchema.safeParse(
      base(group([{ id: 'free1', sizeGB: 1, durationDays: 30, price: 0 }]), {
        maxBucketsPerOwner: 5
      })
    )
    expect(res.success, JSON.stringify((res as any).error?.issues)).to.equal(true)
  })

  it('REJECTS a public free pack with the default unlimited maxBucketsPerOwner (DoS guard)', () => {
    const res = PersistentStorageConfigSchema.safeParse(
      base(group([{ id: 'free1', sizeGB: 1, durationDays: 30, price: 0 }]))
    )
    expect(res.success).to.equal(false)
    expect(JSON.stringify((res as any).error.issues)).to.match(/maxBucketsPerOwner/)
  })

  it('REJECTS a pack whose accessList carries no valid contract address', () => {
    for (const accessList of [[{}], [{ '8996': [] }], [{ '8996': ['not-an-address'] }]]) {
      const res = PersistentStorageConfigSchema.safeParse(
        base(group([{ id: 'staff', sizeGB: 5, durationDays: 30, price: 2, accessList }]))
      )
      expect(
        res.success,
        `accessList ${JSON.stringify(accessList)} should be rejected`
      ).to.equal(false)
      expect(JSON.stringify((res as any).error.issues)).to.match(/accessList/)
    }
  })

  it('rejects a negative price', () => {
    const res = PersistentStorageConfigSchema.safeParse(
      base(group([{ id: 'bad', sizeGB: 1, durationDays: 30, price: -1 }]))
    )
    expect(res.success).to.equal(false)
  })
})
