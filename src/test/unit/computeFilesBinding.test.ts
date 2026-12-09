import { expect } from 'chai'
import sinon from 'sinon'
import { DDO, Service } from '@oceanprotocol/ddo-js'
import { validateFilesStructure } from '../../utils/asset.js'
import { decryptFilesObject } from '../../components/c2d/index.js'
import { OceanNode } from '../../OceanNode.js'

// Regression tests for the compute files-binding fix: a decrypted service `files` blob must
// belong to the DDO + service it is being consumed under, and a blob with no owning
// DDO/service (a raw, caller-supplied encrypted fileObject) must be refused outright.
// These exercise the pure validateFilesStructure predicate and decryptFilesObject's guard;
// the handler-level rejection paths are covered in computeFilesBindingHandlers.test.ts.

const NFT = '0x60A5151266f6D9118e13aA658e2ab5a9109FC6B2'
const DATATOKEN = '0x32b24528675172841d89BBA7504A930B049aBd30'
const OTHER_NFT = '0x3b7aE751aBA144e9A0ffc5A5C1D00bB4055A7bDc'
const OTHER_DATATOKEN = '0x1111111111111111111111111111111111111111'

const ddo = { id: 'did:op:x', nftAddress: NFT } as unknown as DDO
const service = { id: '0', datatokenAddress: DATATOKEN } as unknown as Service

describe('validateFilesStructure (compute/download binding)', () => {
  it('accepts a blob whose nftAddress + datatokenAddress match the DDO + service', () => {
    const decrypted = { nftAddress: NFT, datatokenAddress: DATATOKEN, files: [{}] }
    expect(validateFilesStructure(ddo, service, decrypted)).to.equal(true)
  })

  it('is case-insensitive on the addresses', () => {
    const decrypted = {
      nftAddress: NFT.toLowerCase(),
      datatokenAddress: DATATOKEN.toUpperCase(),
      files: [{}]
    }
    expect(validateFilesStructure(ddo, service, decrypted)).to.equal(true)
  })

  it('rejects a blob whose nftAddress belongs to another asset', () => {
    const decrypted = { nftAddress: OTHER_NFT, datatokenAddress: DATATOKEN, files: [{}] }
    expect(validateFilesStructure(ddo, service, decrypted)).to.equal(false)
  })

  it('rejects a blob whose datatokenAddress belongs to another asset', () => {
    const decrypted = {
      nftAddress: NFT,
      datatokenAddress: OTHER_DATATOKEN,
      files: [{}]
    }
    expect(validateFilesStructure(ddo, service, decrypted)).to.equal(false)
  })

  it('fails closed when the decrypted blob has no binding fields (undefined !== undefined gap)', () => {
    expect(validateFilesStructure(ddo, service, { files: [{}] })).to.equal(false)
  })

  it('fails closed when the DDO/service has no binding fields', () => {
    const decrypted = { nftAddress: NFT, datatokenAddress: DATATOKEN, files: [{}] }
    expect(
      validateFilesStructure({ id: 'did:op:x' } as unknown as DDO, service, decrypted)
    ).to.equal(false)
    expect(
      validateFilesStructure(ddo, { id: '0' } as unknown as Service, decrypted)
    ).to.equal(false)
  })
})

describe('decryptFilesObject refuses blobs with no owning DDO/service', () => {
  it('returns null when no ddo/service is supplied (raw encrypted fileObject vector)', async () => {
    // No binding context: must refuse BEFORE any decryption, so this needs no node/key.
    expect(await decryptFilesObject('0xdeadbeef')).to.equal(null)
    expect(await decryptFilesObject('0xdeadbeef', ddo)).to.equal(null)
    expect(await decryptFilesObject('0xdeadbeef', undefined, service)).to.equal(null)
  })
})

describe('decryptFilesObject binds the decrypted payload to the DDO/service', () => {
  // Stub the node key manager so decrypt returns a chosen plaintext payload without crypto/network.
  function stubDecryptReturning(payload: unknown): void {
    const bytes = Uint8Array.from(Buffer.from(JSON.stringify(payload)))
    sinon.stub(OceanNode, 'getInstance').returns({
      getKeyManager: () => ({ decrypt: () => Promise.resolve(bytes) })
    } as unknown as OceanNode)
  }

  afterEach(() => sinon.restore())

  it('returns files[0] when the decrypted blob matches the DDO + service', async () => {
    stubDecryptReturning({
      nftAddress: '0x60A5151266f6D9118e13aA658e2ab5a9109FC6B2',
      datatokenAddress: '0x32b24528675172841d89BBA7504A930B049aBd30',
      files: [{ url: 'https://data/file1', type: 'url' }]
    })
    const result = await decryptFilesObject('0xdeadbeef', ddo, service)
    expect(result).to.deep.equal({ url: 'https://data/file1', type: 'url' })
  })

  it('returns null when the decrypted blob belongs to another asset (foreign nftAddress)', async () => {
    stubDecryptReturning({
      nftAddress: '0x3b7aE751aBA144e9A0ffc5A5C1D00bB4055A7bDc',
      datatokenAddress: '0x32b24528675172841d89BBA7504A930B049aBd30',
      files: [{ url: 'https://victim/file', type: 'url' }]
    })
    expect(await decryptFilesObject('0xdeadbeef', ddo, service)).to.equal(null)
  })
})
