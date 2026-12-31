import { expect } from 'chai'
import http from 'http'
import https from 'https'

import { RgwAdminHttpClient } from '../../components/persistentStorage/rgwAdminClient.js'

function makeClient(port: number, endpoint?: string): RgwAdminHttpClient {
  return new RgwAdminHttpClient({
    endpoint: endpoint ?? `http://127.0.0.1:${port}`,
    adminPath: 'admin',
    accessKeyId: 'AK',
    secretAccessKey: 'SK',
    region: 'us-east-1',
    httpAgent: new http.Agent(),
    httpsAgent: new https.Agent()
  })
}

describe('RgwAdminHttpClient (RGW Admin Ops, SigV4)', () => {
  it('sends a SigV4-signed PUT to /admin/bucket?quota with the expected params', async () => {
    let captured: any
    const server = http.createServer((req, res) => {
      captured = {
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        amzDate: req.headers['x-amz-date'],
        sha: req.headers['x-amz-content-sha256'],
        host: req.headers.host
      }
      res.statusCode = 200
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    try {
      await makeClient(port).setBucketQuota('on-ps-xyz', 'ocean', 1073741824)
    } finally {
      server.close()
    }

    expect(captured.method).to.equal('PUT')
    expect(captured.url.startsWith('/admin/bucket?')).to.equal(true)
    const params = new URLSearchParams(captured.url.split('?')[1])
    expect(params.get('bucket')).to.equal('on-ps-xyz')
    expect(params.get('uid')).to.equal('ocean')
    expect(params.get('max-size')).to.equal('1073741824')
    expect(params.get('max-objects')).to.equal('-1')
    expect(params.get('enabled')).to.equal('true')
    expect(params.has('quota')).to.equal(true)
    // Authorization is a well-formed SigV4 header over the required signed headers.
    expect(captured.auth).to.match(
      /^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
    )
    expect(captured.amzDate).to.match(/^\d{8}T\d{6}Z$/)
    expect(captured.sha).to.equal(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
  })

  it('rejects on a non-2xx response without leaking the body', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 403
      res.end('access denied: user has no admin caps')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    let error: Error | null = null
    try {
      await makeClient(port).setBucketQuota('b', 'u', 1)
    } catch (e: any) {
      error = e
    } finally {
      server.close()
    }
    expect(error).to.be.instanceOf(Error)
    expect(error!.message).to.contain('HTTP 403')
    expect(error!.message).to.not.contain('admin caps')
  })

  it('rejects an invalid quota size (<= 0)', async () => {
    for (const bad of [-5, 0]) {
      let threw = false
      try {
        await makeClient(1).setBucketQuota('b', 'u', bad)
      } catch {
        threw = true
      }
      expect(threw, `size ${bad} must be rejected`).to.equal(true)
    }
  })

  it('preserves a base path in the admin endpoint (reverse-proxy sub-path)', async () => {
    let capturedUrl = ''
    const server = http.createServer((req, res) => {
      capturedUrl = req.url ?? ''
      res.statusCode = 200
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    try {
      const client = makeClient(port, `http://127.0.0.1:${port}/rgw`)
      await client.setBucketQuota('on-ps-xyz', 'ocean', 1024)
    } finally {
      server.close()
    }
    expect(capturedUrl.startsWith('/rgw/admin/bucket?')).to.equal(true)
  })

  it('checkAccess issues a read-only GET to the admin bucket endpoint', async () => {
    let captured: any = {}
    const server = http.createServer((req, res) => {
      captured = { method: req.method, url: req.url ?? '' }
      res.statusCode = 200
      res.end('[]')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    try {
      await makeClient(port).checkAccess('ocean')
    } finally {
      server.close()
    }
    expect(captured.method).to.equal('GET')
    expect(captured.url.startsWith('/admin/bucket?')).to.equal(true)
    const params = new URLSearchParams(captured.url.split('?')[1])
    expect(params.get('uid')).to.equal('ocean')
    expect(params.get('stats')).to.equal('false')
  })

  it('getBucketQuota parses bucket_quota.max_size (bytes) and enabled', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 200
      res.end(
        JSON.stringify({
          bucket: 'on-ps-xyz',
          bucket_quota: {
            enabled: true,
            check_on_raw: false,
            max_size: 1073741824,
            max_size_kb: 1048576,
            max_objects: -1
          }
        })
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    let quota: { maxSizeBytes: number; enabled: boolean }
    try {
      quota = await makeClient(port).getBucketQuota('on-ps-xyz')
    } finally {
      server.close()
    }
    expect(quota.maxSizeBytes).to.equal(1073741824)
    expect(quota.enabled).to.equal(true)
  })

  it('getBucketQuota reports no quota when bucket_quota is absent/disabled', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 200
      res.end(
        JSON.stringify({ bucket: 'b', bucket_quota: { enabled: false, max_size: -1 } })
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    let quota: { maxSizeBytes: number; enabled: boolean }
    try {
      quota = await makeClient(port).getBucketQuota('b')
    } finally {
      server.close()
    }
    expect(quota.enabled).to.equal(false)
    expect(quota.maxSizeBytes).to.equal(-1)
  })

  it('checkAccess rejects on a non-2xx response', async () => {
    const server = http.createServer((_req, res) => {
      res.statusCode = 403
      res.end('nope')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    let threw = false
    try {
      await makeClient(port).checkAccess('ocean')
    } catch {
      threw = true
    } finally {
      server.close()
    }
    expect(threw).to.equal(true)
  })

  it('rejects (does not hang) when the response is cut short before it completes', async () => {
    // Server announces a body, sends part of it, then destroys the socket. Without handling response
    // 'error'/'close', the promise would never settle (hanging init / a quota call's rollback).
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '100' })
      res.write('partial')
      res.socket?.destroy()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    let threw = false
    try {
      await makeClient(port).setBucketQuota('b', 'u', 1024)
    } catch {
      threw = true
    } finally {
      server.close()
    }
    expect(threw, 'a premature close must reject, not hang').to.equal(true)
  })

  it('does not double-encode an already-encoded base path in the admin endpoint', async () => {
    let capturedUrl = ''
    const server = http.createServer((req, res) => {
      capturedUrl = req.url ?? ''
      res.statusCode = 200
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const { port } = server.address() as any
    try {
      // `/rgw%20api` is an already-percent-encoded reverse-proxy path; it must be sent once-encoded
      // (`/rgw%20api`), not re-encoded to `/rgw%2520api`.
      const client = makeClient(port, `http://127.0.0.1:${port}/rgw%20api`)
      await client.setBucketQuota('on-ps-xyz', 'ocean', 1024)
    } finally {
      server.close()
    }
    expect(capturedUrl.startsWith('/rgw%20api/admin/bucket?')).to.equal(true)
    expect(capturedUrl).to.not.contain('%2520')
  })
})
