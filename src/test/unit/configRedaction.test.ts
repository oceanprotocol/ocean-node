import { expect } from 'chai'
import {
  redactConfigSecrets,
  configContainsRedactedPlaceholder,
  REDACTED_PLACEHOLDER
} from '../../utils/config/builder.js'

const HIDDEN = '[*** HIDDEN CONTENT ***]'

// Regression test for the admin-config secret-redaction fix: fetchConfig/pushConfig must not
// return jwtSecret, DB credentials or KMS config — not only the private key.
describe('redactConfigSecrets', () => {
  function sampleConfig(): any {
    return {
      jwtSecret: 'super-secret-jwt',
      rateLimit: 30,
      keys: {
        ethAddress: '0xabc',
        privateKey: '0xdeadbeef',
        gcpKmsConfig: { projectId: 'p', keyName: 'k' }
      },
      dbConfig: {
        dbType: 'postgresql',
        url: 'postgres://dbuser:dbpass@host:5432/ocean',
        username: 'dbuser',
        password: 'dbpass'
      },
      persistentStorage: {
        type: 's3',
        options: {
          endpoint: 'https://s3.example.com',
          objectKey: 'bucket/path',
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 's3-secret'
        }
      },
      dockerRegistrysAuth: [
        { registry: 'ghcr.io', auth: 'dXNlcjpwYXNz' } // base64 user:pass
      ],
      passContainerEnvs: { MY_API_KEY: 'super-secret-key', OTHER: 'also-secret' },
      over: { privateKey: '0xdeadbeef' },
      supportedNetworks: { '8996': { chainId: 8996, network: 'development' } }
    }
  }

  it('redacts jwtSecret', () => {
    expect(redactConfigSecrets(sampleConfig()).jwtSecret).to.equal(HIDDEN)
  })

  it('redacts the private key and the KMS config', () => {
    const out = redactConfigSecrets(sampleConfig())
    expect(out.keys.privateKey).to.equal(HIDDEN)
    expect(out.keys.gcpKmsConfig).to.equal(HIDDEN)
    // non-secret key fields are preserved
    expect(out.keys.ethAddress).to.equal('0xabc')
  })

  it('redacts DB credentials (password + username)', () => {
    const out = redactConfigSecrets(sampleConfig())
    expect(out.dbConfig.password).to.equal(HIDDEN)
    expect(out.dbConfig.username).to.equal(HIDDEN)
    // non-secret db fields are preserved
    expect(out.dbConfig.dbType).to.equal('postgresql')
  })

  it('strips user:pass credentials embedded in dbConfig.url, keeping host/path', () => {
    const out = redactConfigSecrets(sampleConfig())
    expect(out.dbConfig.url).to.not.include('dbpass')
    expect(out.dbConfig.url).to.not.include('dbuser')
    expect(out.dbConfig.url).to.include('host:5432')
  })

  it('redacts S3 persistent-storage credentials but keeps endpoint/objectKey', () => {
    const out = redactConfigSecrets(sampleConfig())
    expect(out.persistentStorage.options.accessKeyId).to.equal(HIDDEN)
    expect(out.persistentStorage.options.secretAccessKey).to.equal(HIDDEN)
    expect(out.persistentStorage.options.endpoint).to.equal('https://s3.example.com')
    expect(out.persistentStorage.options.objectKey).to.equal('bucket/path')
  })

  it('redacts docker registry auth (base64 user:pass)', () => {
    const out = redactConfigSecrets(sampleConfig())
    expect(out.dockerRegistrysAuth[0].auth).to.equal(HIDDEN)
    expect(out.dockerRegistrysAuth[0].registry).to.equal('ghcr.io')
  })

  it('redacts the whole passContainerEnvs map (value-secrets under arbitrary keys)', () => {
    const out = redactConfigSecrets(sampleConfig())
    expect(out.passContainerEnvs).to.equal(HIDDEN)
  })

  it('drops the `over` copy of the key', () => {
    expect(redactConfigSecrets(sampleConfig())).to.not.have.property('over')
  })

  it('does not mutate the source config', () => {
    const src = sampleConfig()
    redactConfigSecrets(src)
    expect(src.jwtSecret).to.equal('super-secret-jwt')
    expect(src.keys.privateKey).to.equal('0xdeadbeef')
  })

  it('keeps non-secret fields intact', () => {
    const out = redactConfigSecrets(sampleConfig())
    expect(out.rateLimit).to.equal(30)
    expect(out.supportedNetworks['8996'].chainId).to.equal(8996)
  })

  it('surfaces a redacted privateKey even when the source keys object omits it', () => {
    const out = redactConfigSecrets({ keys: {} } as any)
    expect(out.keys.privateKey).to.equal(HIDDEN)
  })

  it('is a no-op on null / primitive input (does not throw on delete over)', () => {
    expect(redactConfigSecrets(null as any)).to.equal(null)
    expect(redactConfigSecrets(undefined as any)).to.equal(undefined)
  })
})

describe('configContainsRedactedPlaceholder', () => {
  it('detects the placeholder at the top level', () => {
    expect(
      configContainsRedactedPlaceholder({ jwtSecret: REDACTED_PLACEHOLDER })
    ).to.equal(true)
  })

  it('detects the placeholder nested and inside arrays', () => {
    expect(
      configContainsRedactedPlaceholder({ keys: { privateKey: REDACTED_PLACEHOLDER } })
    ).to.equal(true)
    expect(
      configContainsRedactedPlaceholder({ list: [{ auth: REDACTED_PLACEHOLDER }] })
    ).to.equal(true)
  })

  it('is false for a config with only real values', () => {
    expect(
      configContainsRedactedPlaceholder({
        jwtSecret: 'real',
        dbConfig: { password: 'p' }
      })
    ).to.equal(false)
  })

  it('is false for null / primitive input', () => {
    expect(configContainsRedactedPlaceholder(null)).to.equal(false)
    expect(configContainsRedactedPlaceholder(42)).to.equal(false)
  })

  it('detects the placeholder inside a JSON-string field', () => {
    // a fetchConfig response echoed back may carry dockerRegistrysAuth as a JSON string
    expect(
      configContainsRedactedPlaceholder({
        dockerRegistrysAuth: `[{"registry":"ghcr.io","auth":"${HIDDEN}"}]`
      })
    ).to.equal(true)
  })

  it('is false for a JSON-string field with only real credentials', () => {
    // real credentials must NOT be rejected, only the placeholder literal
    expect(
      configContainsRedactedPlaceholder({
        dockerRegistrysAuth: '[{"registry":"ghcr.io","auth":"dXNlcjpwYXNz"}]'
      })
    ).to.equal(false)
  })

  it('detects the placeholder inside an object-form JSON-string (map shape)', () => {
    expect(
      configContainsRedactedPlaceholder({
        dockerRegistrysAuth: `{"ghcr.io":{"auth":"${HIDDEN}"}}`
      })
    ).to.equal(true)
  })

  it('detects the placeholder hidden behind JSON unicode escapes (\\u005b for [)', () => {
    // the raw string has no literal "[*** HIDDEN CONTENT ***]" — it is "[*** ...]" — yet
    // JSON.parse decodes it back to the placeholder, so the check must decode before testing
    const escaped = '{"ghcr.io":{"auth":"\\u005b*** HIDDEN CONTENT ***]"}}'
    expect(escaped.includes(HIDDEN)).to.equal(false) // guard: raw substring genuinely absent
    expect(JSON.parse(escaped)['ghcr.io'].auth).to.equal(HIDDEN) // guard: decodes to placeholder
    expect(configContainsRedactedPlaceholder({ dockerRegistrysAuth: escaped })).to.equal(
      true
    )
  })

  it('detects an escaped placeholder inside double-encoded JSON (persistentStorage)', () => {
    // persistentStorage accepts double-encoded JSON (schema parses twice); the escaped
    // placeholder only appears after both decodes, so a single raw parse must not stop early
    const inner =
      '{"type":"s3","options":{"secretAccessKey":"\\u005b*** HIDDEN CONTENT ***]"}}'
    const doubleEncoded = JSON.stringify(inner)
    expect(doubleEncoded.includes(HIDDEN)).to.equal(false) // guard: raw substring absent
    expect(
      configContainsRedactedPlaceholder({ persistentStorage: doubleEncoded })
    ).to.equal(true)
  })

  it('detects an escaped placeholder inside single-quoted JSON (persistentStorage)', () => {
    // persistentStorage also accepts single-quoted JSON (schema normalises ' -> ")
    const singleQuoted =
      "{'options':{'secretAccessKey':'\\u005b*** HIDDEN CONTENT ***]'}}"
    expect(singleQuoted.includes(HIDDEN)).to.equal(false) // guard: raw substring absent
    expect(
      configContainsRedactedPlaceholder({ persistentStorage: singleQuoted })
    ).to.equal(true)
  })
})

describe('redactConfigSecrets - URLs and JSON-string fields', () => {
  it('strips userinfo from a network rpc and keeps the host', () => {
    const out: any = redactConfigSecrets({
      supportedNetworks: {
        '137': { rpc: 'https://user:secret@polygon.example/v1', chainId: 137 }
      }
    })
    expect(out.supportedNetworks['137'].rpc).to.not.include('secret')
    expect(out.supportedNetworks['137'].rpc).to.include('polygon.example')
  })

  it('strips userinfo from every fallbackRPCs array element', () => {
    const out: any = redactConfigSecrets({
      supportedNetworks: {
        '137': {
          fallbackRPCs: ['https://u:p@rpc1.example/x', 'https://clean.example/y']
        }
      }
    })
    const rpcs = out.supportedNetworks['137'].fallbackRPCs
    expect(rpcs[0]).to.not.include('u:p@')
    expect(rpcs[0]).to.include('rpc1.example')
    expect(rpcs[1]).to.equal('https://clean.example/y')
  })

  it('removes userinfo up to the last @ when the password contains @ (non-standard URL)', () => {
    // a value new URL() refuses (bare authority) exercises the regex fallback
    const out: any = redactConfigSecrets({
      dbConfig: { url: '//user:p@ss@host:5432/db' }
    })
    expect(out.dbConfig.url).to.equal('//host:5432/db')
  })

  it('redacts secrets inside a JSON-string dockerRegistrysAuth', () => {
    const out: any = redactConfigSecrets({
      dockerRegistrysAuth: '[{"registry":"ghcr.io","auth":"dXNlcjpwYXNz"}]'
    })
    const parsed = JSON.parse(out.dockerRegistrysAuth)
    expect(parsed[0].auth).to.equal(HIDDEN)
    expect(parsed[0].registry).to.equal('ghcr.io')
  })

  it('redacts secrets inside a JSON-string persistentStorage', () => {
    const out: any = redactConfigSecrets({
      persistentStorage: JSON.stringify({
        type: 's3',
        options: { endpoint: 'https://s3', accessKeyId: 'AK', secretAccessKey: 'SK' }
      })
    })
    const parsed = JSON.parse(out.persistentStorage)
    expect(parsed.options.accessKeyId).to.equal(HIDDEN)
    expect(parsed.options.secretAccessKey).to.equal(HIDDEN)
    expect(parsed.options.endpoint).to.equal('https://s3')
  })

  it('redacts flat DB_* keys an operator may put directly in config.json', () => {
    const out: any = redactConfigSecrets({
      DB_USERNAME: 'admin',
      DB_PASSWORD: 'hunter2',
      DB_URL: 'https://admin:hunter2@es.example:9200'
    })
    expect(out.DB_USERNAME).to.equal(HIDDEN)
    expect(out.DB_PASSWORD).to.equal(HIDDEN)
    expect(out.DB_URL).to.not.include('hunter2')
    expect(out.DB_URL).to.include('es.example:9200')
  })

  it('still redacts nested dbConfig credentials', () => {
    const out: any = redactConfigSecrets({
      dbConfig: {
        dbType: 'postgresql',
        username: 'admin',
        password: 'hunter2',
        url: 'postgres://admin:hunter2@db.example:5432/ocean'
      }
    })
    expect(out.dbConfig.username).to.equal(HIDDEN)
    expect(out.dbConfig.password).to.equal(HIDDEN)
    expect(out.dbConfig.url).to.not.include('hunter2')
    expect(out.dbConfig.url).to.include('db.example:5432')
    expect(out.dbConfig.dbType).to.equal('postgresql')
  })
})
