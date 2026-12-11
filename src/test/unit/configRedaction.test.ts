import { expect } from 'chai'
import {
  redactConfigSecrets,
  configContainsRedactedPlaceholder,
  restoreRedactedConfigValues,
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

  it('strips rpc userinfo inside a JSON-string supportedNetworks', () => {
    // schemas.ts accepts supportedNetworks as a JSON string too; a key walk cannot see the
    // credentials inside, so the string form must be parsed/redacted/re-serialized.
    const out: any = redactConfigSecrets({
      supportedNetworks:
        '{"137":{"chainId":137,"rpc":"https://user:secret@polygon.example/v1"}}'
    })
    expect(out.supportedNetworks).to.not.include('secret')
    const parsed = JSON.parse(out.supportedNetworks)
    expect(parsed['137'].rpc).to.not.include('secret')
    expect(parsed['137'].rpc).to.include('polygon.example')
  })

  it('strips rpc userinfo inside a JSON-string indexingNetworks', () => {
    const out: any = redactConfigSecrets({
      indexingNetworks: '{"137":{"chainId":137,"rpc":"https://u:p@idx.example/v1"}}'
    })
    expect(out.indexingNetworks).to.not.include('u:p@')
    const parsed = JSON.parse(out.indexingNetworks)
    expect(parsed['137'].rpc).to.not.include('u:p@')
    expect(parsed['137'].rpc).to.include('idx.example')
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

  // Both forms below are accepted by schemas.ts persistentStorage preprocess; a single JSON.parse
  // would fail on them and leak the S3 credentials verbatim in the fetchConfig response.
  it('redacts secrets inside a SINGLE-QUOTED JSON persistentStorage', () => {
    const out: any = redactConfigSecrets({
      persistentStorage:
        "{'type':'s3','options':{'endpoint':'https://s3','accessKeyId':'AK','secretAccessKey':'SK'}}"
    })
    expect(out.persistentStorage).to.not.include('AK')
    expect(out.persistentStorage).to.not.include('SK')
    const parsed = JSON.parse(out.persistentStorage)
    expect(parsed.options.accessKeyId).to.equal(HIDDEN)
    expect(parsed.options.secretAccessKey).to.equal(HIDDEN)
    expect(parsed.options.endpoint).to.equal('https://s3')
  })

  it('redacts secrets inside a DOUBLE-ENCODED JSON persistentStorage', () => {
    const inner = JSON.stringify({
      type: 's3',
      options: { endpoint: 'https://s3', accessKeyId: 'AK', secretAccessKey: 'SK' }
    })
    const out: any = redactConfigSecrets({ persistentStorage: JSON.stringify(inner) })
    expect(out.persistentStorage).to.not.include('AK')
    expect(out.persistentStorage).to.not.include('SK')
    const parsed = JSON.parse(out.persistentStorage)
    expect(parsed.options.accessKeyId).to.equal(HIDDEN)
    expect(parsed.options.secretAccessKey).to.equal(HIDDEN)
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

// The fetch -> edit -> push round-trip: restoreRedactedConfigValues is the inverse of
// redactConfigSecrets. It must restore every still-redacted field (placeholder secrets AND
// credential-stripped URLs) from the live config, while letting genuine edits through, so a
// pushed-back fetchConfig response never blanks a real secret.
describe('restoreRedactedConfigValues', () => {
  it('restores a placeholder secret from the reference, keeping genuine edits', () => {
    const reference = { jwtSecret: 'real-secret', rateLimit: 30 }
    const pushed = { jwtSecret: REDACTED_PLACEHOLDER, rateLimit: 42 }
    const out: any = restoreRedactedConfigValues(pushed, reference)
    expect(out.jwtSecret).to.equal('real-secret')
    expect(out.rateLimit).to.equal(42)
  })

  it('keeps a genuinely changed secret (not equal to the placeholder)', () => {
    const out: any = restoreRedactedConfigValues(
      { jwtSecret: 'brand-new-secret' },
      { jwtSecret: 'real-secret' }
    )
    expect(out.jwtSecret).to.equal('brand-new-secret')
  })

  it('restores nested DB credentials from the reference', () => {
    const reference = {
      dbConfig: { dbType: 'postgresql', username: 'dbuser', password: 'dbpass' }
    }
    const pushed = {
      dbConfig: {
        dbType: 'postgresql',
        username: REDACTED_PLACEHOLDER,
        password: REDACTED_PLACEHOLDER
      }
    }
    const out: any = restoreRedactedConfigValues(pushed, reference)
    expect(out.dbConfig.username).to.equal('dbuser')
    expect(out.dbConfig.password).to.equal('dbpass')
    expect(out.dbConfig.dbType).to.equal('postgresql')
  })

  // Reviewer point 2: a credential-stripped URL carries NO placeholder, so it would otherwise
  // sail through unnoticed and overwrite the real credentialed URL on push.
  it('restores a credential-stripped dbConfig.url from the reference', () => {
    const realUrl = 'postgres://dbuser:dbpass@host:5432/ocean'
    const stripped = redactConfigSecrets({ dbConfig: { url: realUrl } }).dbConfig.url
    expect(stripped).to.not.include('dbpass') // guard: the pushed value really was stripped
    const out: any = restoreRedactedConfigValues(
      { dbConfig: { url: stripped } },
      { dbConfig: { url: realUrl } }
    )
    expect(out.dbConfig.url).to.equal(realUrl)
  })

  it('keeps a genuinely changed URL (different host) rather than restoring', () => {
    const out: any = restoreRedactedConfigValues(
      { dbConfig: { url: 'postgres://newhost:5432/ocean' } },
      { dbConfig: { url: 'postgres://dbuser:dbpass@host:5432/ocean' } }
    )
    expect(out.dbConfig.url).to.equal('postgres://newhost:5432/ocean')
  })

  it('restores stripped fallbackRPCs elements from the reference, element-wise', () => {
    const real = ['https://u:p@rpc1.example/x', 'https://clean.example/y']
    const stripped = redactConfigSecrets({
      supportedNetworks: { '137': { fallbackRPCs: real } }
    }).supportedNetworks['137'].fallbackRPCs
    const out: any = restoreRedactedConfigValues(
      { supportedNetworks: { '137': { fallbackRPCs: stripped } } },
      { supportedNetworks: { '137': { fallbackRPCs: real } } }
    )
    expect(out.supportedNetworks['137'].fallbackRPCs).to.deep.equal(real)
  })

  it('restores secrets inside a JSON-string field (dockerRegistrysAuth)', () => {
    const real = [{ registry: 'ghcr.io', auth: 'dXNlcjpwYXNz' }]
    const redacted = redactConfigSecrets({
      dockerRegistrysAuth: JSON.stringify(real)
    }).dockerRegistrysAuth
    expect(redacted).to.include(HIDDEN) // guard: the pushed JSON string really carried a placeholder
    const out: any = restoreRedactedConfigValues(
      { dockerRegistrysAuth: redacted },
      { dockerRegistrysAuth: JSON.stringify(real) }
    )
    expect(JSON.parse(out.dockerRegistrysAuth)[0].auth).to.equal('dXNlcjpwYXNz')
  })

  it('restores rpc userinfo inside a JSON-string supportedNetworks', () => {
    const real = '{"137":{"chainId":137,"rpc":"https://u:p@polygon.example/v1"}}'
    const stripped = redactConfigSecrets({ supportedNetworks: real }).supportedNetworks
    expect(stripped).to.not.include('u:p@') // guard: the pushed string was credential-stripped
    const out: any = restoreRedactedConfigValues(
      { supportedNetworks: stripped },
      { supportedNetworks: real }
    )
    expect(JSON.parse(out.supportedNetworks)['137'].rpc).to.equal(
      'https://u:p@polygon.example/v1'
    )
  })

  // The pushConfig response returns JSON-string fields in their normalized OBJECT form, while the
  // file may still store them as a JSON STRING. Pushing that response back must still restore the
  // masked credentials rather than leave the placeholder (which would wrongly 400).
  it('restores an OBJECT-form field against a JSON-STRING reference', () => {
    const real = [{ registry: 'ghcr.io', auth: 'dXNlcjpwYXNz' }]
    const out: any = restoreRedactedConfigValues(
      { dockerRegistrysAuth: [{ registry: 'ghcr.io', auth: REDACTED_PLACEHOLDER }] },
      { dockerRegistrysAuth: JSON.stringify(real) } // reference stored as a JSON string
    )
    expect(out.dockerRegistrysAuth[0].auth).to.equal('dXNlcjpwYXNz')
    expect(configContainsRedactedPlaceholder(out)).to.equal(false)
  })

  // fallbackRPCs are restored by matching each endpoint by value, not by array index, so a client
  // that reorders or drops entries does not end up with credential-free URLs saved.
  it('restores reordered fallbackRPCs by endpoint, not by position', () => {
    const a = 'https://ua:pa@rpc-a.example/x'
    const b = 'https://ub:pb@rpc-b.example/y'
    const sa = redactConfigSecrets({ dbConfig: { url: a } }).dbConfig.url
    const sb = redactConfigSecrets({ dbConfig: { url: b } }).dbConfig.url
    const out: any = restoreRedactedConfigValues(
      { supportedNetworks: { '137': { fallbackRPCs: [sb, sa] } } }, // reversed order
      { supportedNetworks: { '137': { fallbackRPCs: [a, b] } } }
    )
    expect(out.supportedNetworks['137'].fallbackRPCs).to.deep.equal([b, a])
  })

  it('restores remaining fallbackRPCs when the client dropped the first entry', () => {
    const a = 'https://ua:pa@rpc-a.example/x'
    const b = 'https://ub:pb@rpc-b.example/y'
    const sb = redactConfigSecrets({ dbConfig: { url: b } }).dbConfig.url
    const out: any = restoreRedactedConfigValues(
      { supportedNetworks: { '137': { fallbackRPCs: [sb] } } }, // first (a) removed
      { supportedNetworks: { '137': { fallbackRPCs: [a, b] } } }
    )
    expect(out.supportedNetworks['137'].fallbackRPCs).to.deep.equal([b])
  })

  it('marks an AMBIGUOUS stripped fallbackRPC so the push is rejected, not silently stripped', () => {
    // two different credentialed endpoints strip to the same value: we cannot pick the right
    // credentials, so the element is marked redacted and the safety-net check will refuse the push
    const stripped = 'https://rpc.example/x'
    const out: any = restoreRedactedConfigValues(
      { supportedNetworks: { '137': { fallbackRPCs: [stripped] } } },
      {
        supportedNetworks: {
          '137': {
            fallbackRPCs: ['https://u1:p1@rpc.example/x', 'https://u2:p2@rpc.example/x']
          }
        }
      }
    )
    expect(configContainsRedactedPlaceholder(out)).to.equal(true)
  })

  // Reviewer point 1: fetchConfig force-surfaces keys.privateKey as redacted even when the file
  // has none (key comes from env). Pushing that back must neither be rejected nor saved as the
  // literal — the field is simply dropped so the live key stands.
  it('drops an unmappable keys.privateKey placeholder so it is never persisted', () => {
    const out: any = restoreRedactedConfigValues(
      { keys: { privateKey: REDACTED_PLACEHOLDER } },
      { keys: {} }
    )
    expect(out.keys).to.not.have.property('privateKey')
    expect(configContainsRedactedPlaceholder(out)).to.equal(false)
  })

  it('leaves an unmappable non-key secret placeholder in place (so the push is rejected)', () => {
    // auth under a registry the live config does not hold maps to no real value: it stays, and
    // the caller's safety-net check will refuse the push rather than guess a credential.
    const out: any = restoreRedactedConfigValues(
      { dockerRegistrysAuth: [{ registry: 'ghcr.io', auth: REDACTED_PLACEHOLDER }] },
      {}
    )
    expect(configContainsRedactedPlaceholder(out)).to.equal(true)
  })

  it('does not mutate the pushed input or the reference', () => {
    const pushed = { jwtSecret: REDACTED_PLACEHOLDER }
    const reference = { jwtSecret: 'real-secret' }
    restoreRedactedConfigValues(pushed, reference)
    expect(pushed.jwtSecret).to.equal(REDACTED_PLACEHOLDER)
    expect(reference.jwtSecret).to.equal('real-secret')
  })

  it('is a no-op on null / primitive input', () => {
    expect(restoreRedactedConfigValues(null as any, {})).to.equal(null)
    expect(restoreRedactedConfigValues(42 as any, {})).to.equal(42)
  })
})
