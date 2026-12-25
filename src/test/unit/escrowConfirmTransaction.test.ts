import { expect } from 'chai'
import { Escrow } from '../../components/core/utils/escrow.js'
import type { BlockchainRegistry } from '../../components/BlockchainRegistry/index.js'
import { ZERO_PAYMENT_TX } from '../../utils/constants.js'

// confirmTransaction must inspect the receipt STATUS, not merely that the wait resolved: ethers v6
// resolves waitForTransaction even when the tx reverted (receipt.status === 0) and returns null on
// timeout. An escrow cancel that reverts must NOT be trusted as a refund, or a stranded lock would be
// reported "cancelled". These tests pin that receipt-status check in the shared Escrow layer.
describe('Escrow.confirmTransaction (receipt status)', () => {
  function makeEscrow(receipt: unknown, onWait?: () => void): Escrow {
    const provider = {
      waitForTransaction: () => {
        if (onWait) onWait()
        return Promise.resolve(receipt)
      }
    }
    const blockchain = { getProvider: () => Promise.resolve(provider) }
    const registry = {
      getBlockchain: () => blockchain
    } as unknown as BlockchainRegistry
    return new Escrow({} as any, 0, registry)
  }

  it('returns true for a successful receipt (status 1)', async () => {
    const escrow = makeEscrow({ status: 1 })
    expect(await escrow.confirmTransaction(8996, '0xabc')).to.equal(true)
  })

  it('returns false for a REVERTED receipt (status 0)', async () => {
    const escrow = makeEscrow({ status: 0 })
    expect(await escrow.confirmTransaction(8996, '0xabc')).to.equal(false)
  })

  it('returns false when the receipt is null (timeout / not mined)', async () => {
    const escrow = makeEscrow(null)
    expect(await escrow.confirmTransaction(8996, '0xabc')).to.equal(false)
  })

  it('returns true for the zero-payment sentinel without touching the chain', async () => {
    let waited = false
    const escrow = makeEscrow({ status: 1 }, () => {
      waited = true
    })
    expect(await escrow.confirmTransaction(8996, ZERO_PAYMENT_TX)).to.equal(true)
    expect(waited).to.equal(false)
  })
})
