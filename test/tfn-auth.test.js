const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { webcrypto, verify, X509Certificate } = require('node:crypto')
require('reflect-metadata')
const { Pkcs10CertificateRequest, X509CertificateGenerator } = require('@peculiar/x509')
const { constructServer } = require('../server')
const { QishuiClient } = require('../src/qishuiClient')

const registration = { client_key: 'private-client', app_identity: 'private-app', signature: 'private-signature' }
const config = { authMode: 'tfn', carAuth: { registration } }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const id = '7981234567890123456'
const decode = value => Buffer.from(value, 'base64').toString()

async function mockPlatform(t) {
  const send = global.fetch
  t.after(() => { global.fetch = send })
  const issuer = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const mock = { calls: [], tickets: 0, user: id }
  global.fetch = async (url, options) => {
    const headers = new Headers(options.headers)
    mock.calls.push({ url, ...options, sent: headers })
    const data = payload => Response.json({ data: { error_code: 0, ...payload } })
    switch (url.pathname) {
      case '/oauth/get_qrcode/':
        return data({ token: 'private-token', qrcode: png })
      case '/oauth/check_qrcode/':
        if (mock.status) return data({ status: mock.status })
        return data({ status: 'confirmed', auth_code: 'private-auth+/' })
      case '/api/luna/v1/platform/access/code/get/':
        return data({ open_uid: 'private-open', access_code: 'private-access+/', expires_time: mock.expiry ?? '600' })
      case '/api/luna/v1/platform/access/code/refresh/':
        await mock.wait
        return data({ open_id: mock.changedId, access_code: 'private-next', expires_time: Date.now() + 1200000 })
      case '/passport/open/get_access_ticket/': {
        const previous = headers.get('bd-ticket-guard-client-cert')
        if (previous) {
          assert.equal(previous, mock.certificate)
          assert.equal(headers.has('bd-ticket-guard-client-csr'), false)
          return dataWithTicket({ ticket: 'private-ticket-' + ++mock.tickets, ts_sign: 'private-proof' })
        }
        const csr = new Pkcs10CertificateRequest(decode(headers.get('bd-ticket-guard-client-csr')))
        assert.equal(await csr.verify(webcrypto), true)
        assert.match(csr.subject, /CN=bd-ticket-guard/)
        const cert = await X509CertificateGenerator.create({
          subject: csr.subject, issuer: 'CN=Test', signingKey: issuer.privateKey,
          publicKey: mock.mismatch ? issuer.publicKey : csr.publicKey,
          signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
        }, webcrypto)
        const payload = {
          client_cert: cert.toString('pem'), ticket: 'private-ticket-' + ++mock.tickets, ts_sign: 'private-proof',
        }
        mock.certificate = Buffer.from(payload.client_cert).toString('base64')
        return dataWithTicket(payload)
        function dataWithTicket(payload) {
          return Response.json({ err_no: mock.ticketError ?? 0, data: { error_code: 0 } }, {
            headers: { 'bd-ticket-guard-server-data': Buffer.from(JSON.stringify(payload)).toString('base64') },
          })
        }
      }
      case '/api/luna/v1/platform/me/playlist/':
      case '/api/luna/v1/platform/me/collection/mixed/': {
        const body = JSON.parse(options.body)
        assert.equal(body.common_params.user_id, id)
        assert.ok(headers.has('bd-ticket-guard-client-data'))
        return data({ items: [{ playlist: { base_info: { id: '7645678901234567890', title: '收藏', secret: 'private-data' } } }] })
      }
      case '/api/luna/v1/platform/me/info/': {
        const cert = new X509Certificate(decode(headers.get('bd-ticket-guard-client-cert')))
        const proof = JSON.parse(decode(headers.get('bd-ticket-guard-client-data')))
        const ticket = headers.get('access-token')
        assert.equal(proof.ts_sign, 'private-proof')
        assert.equal(proof.req_content, 'ticket,path,timestamp')
        assert.ok(Math.abs(proof.timestamp - Date.now() / 1000) < 5)
        const message = 'ticket=' + ticket + '&path=' + url.pathname + '&timestamp=' + proof.timestamp
        assert.ok(verify('sha256', Buffer.from(message), cert.publicKey, Buffer.from(proof.req_sign, 'base64')))
        return Response.json({ err_no: 0, data: { my_info: {
          id: mock.user, nickname: '用户', is_vip: 1, ticket, medium_avatar_url: 'https://example.org/avatar.png',
        } } })
      }
      default: throw new Error('Unexpected request')
    }
  }
  return mock
}

for (const authMode of ['car','tfn']) test(authMode + ' QR, ticket proof, session renewal and local logout over HTTP', async t => {
  const app = (await constructServer({ ...config, authMode })).listen(0, '127.0.0.1')
  t.after(() => app.close())
  await once(app, 'listening')
  const send = global.fetch
  const mock = await mockPlatform(t)
  async function request(path, body, status = 200) {
    const r = await send('http://127.0.0.1:' + app.address().port + '/auth/' + path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', Cookie: 'sessionid=private-cookie' },
    })
    const result = await r.json()
    assert.equal(r.status, status, JSON.stringify(result))
    assert.equal(r.headers.get('cache-control'), 'no-store')
    assert.doesNotMatch(JSON.stringify(result), /private-|BEGIN CERTIFICATE|bd-ticket-guard/)
    return result.data
  }
  const qr = await request('qrcode')
  assert.equal(qr.scan_app, 'douyin')
  assert.equal(qr.source_strategy, authMode)
  assert.equal(qr.qrcode, 'data:image/png;base64,' + png)
  const result = await request('qrcode/status', { token: qr.token })
  const auth = result.auth
  assert.ok(auth.sessionid.startsWith(authMode + "_"))
  assert.ok(Math.abs(auth.expire_time - Date.now() / 1000 - 600) < 5)
  assert.deepEqual(result.profile, { id, nickname: '用户', is_vip: true, avatar_url: 'https://example.org/avatar.png' })
  await request('qrcode/status', { token: qr.token }, 400)
  await request('refresh?sessionid=bad', {}, 400)
  await request('logout?sessionid=bad', {}, 400)
  const renewed = await request('refresh', auth)
  assert.ok(Math.abs(renewed.auth.expire_time - Date.now() / 1000 - 1200) < 5)
  assert.equal(renewed.auth.sessionid, auth.sessionid)
  assert.deepEqual((await request('me', auth)).profile, result.profile)
  assert.equal((await request('logout', auth)).logged_out, true)
  await request('me', auth, 401)
  await request('refresh', auth, 401)
  assert.equal(mock.calls.length, 9)
  const [qrCall, poll, code, first, initial, refresh, second, after, last] = mock.calls
  for (const call of mock.calls) {
    assert.equal(call.sent.get('user-agent'), 'LunaOpenSDK/1.0.10')
    assert.equal(call.sent.has('cookie'), false)
    assert.equal(call.redirect, 'error')
  }
  assert.equal(qrCall.url.searchParams.get('client_key'), registration.client_key)
  assert.equal(poll.url.searchParams.get('token'), 'private-token')
  assert.equal(code.url.searchParams.get('auth_code'), 'private-auth+/')
  assert.equal(refresh.url.searchParams.get('access_code'), 'private-access+/')
  for (const call of [code, initial, refresh, after, last]) {
    const params = call.url.searchParams
    assert.equal(params.get('app_name'), 'byte_autoservice_lite')
    assert.equal(params.get('sdk_version_code'), '100000100')
    assert.match(params.get('device_id'), /^7\d{18}$/)
    assert.equal(params.get('did'), code.url.searchParams.get('device_id'))
  }
  for (const call of [first, second]) {
    assert.equal(call.url.origin, 'https://open-client.douyin.com')
    assert.equal(call.method, 'POST')
    assert.equal(call.url.searchParams.get('client_key'), registration.client_key)
    assert.equal(call.sent.get('bd-ticket-guard-version'), '1')
    const form = new URLSearchParams(call.body)
    assert.equal(form.get('open_id'), 'private-open')
    assert.equal(form.get('access_code'), call === first ? 'private-access+/' : 'private-next')
  }
  assert.equal(initial.sent.get('access-token'), 'private-ticket-1')
  assert.equal(last.sent.get('access-token'), 'private-ticket-2')
  assert.deepEqual(JSON.parse(initial.body), { common_params: {} })
  assert.deepEqual(JSON.parse(last.body), { common_params: { user_id: id } })
})

test('tfn fails closed on missing registration and mismatched certificate', async t => {
  const mock = await mockPlatform(t)
  const empty = new QishuiClient({ authMode: 'tfn', carAuth: { registration: {} } })
  await assert.rejects(empty.authQrcode(), { status: 503 })
  assert.equal(mock.calls.length, 0)
  mock.mismatch = true
  const client = new QishuiClient(config)
  const qr = await client.authQrcode()
  await assert.rejects(client.authQrcodeStatus(qr), { status: 502, details: { stage: 'ticket_provider' } })
  assert.equal(client.carAuth.sessions.size, 0)
  await assert.rejects(client.authQrcodeStatus(qr), { status: 400 })
})

test('refusal, upstream rejection and expired access codes cannot issue a session', async t => {
  const mock = await mockPlatform(t)
  const client = new QishuiClient(config)
  const qr = await client.authQrcode()
  for (const status of ['new', 'scanned', 'refused']) {
    mock.status = status
    assert.equal((await client.authQrcodeStatus(qr)).status, status)
  }
  await assert.rejects(client.authQrcodeStatus(qr), { status: 400 })
  assert.equal(mock.tickets, 0)
  mock.status = undefined
  mock.ticketError = 42
  await assert.rejects(client.authQrcodeStatus(await client.authQrcode()), {
    status: 502, details: { stage: 'access_ticket', status_code: '42' },
  })
  mock.ticketError = 0
  mock.expiry = Math.floor(Date.now() / 1000) - 10
  await assert.rejects(client.authQrcodeStatus(await client.authQrcode()), {
    status: 502, details: { stage: 'ticket_provider' },
  })
  assert.equal(client.carAuth.sessions.size, 0)
  assert.equal(client.carAuth.pending.size, 0)
  assert.equal(mock.calls.some(call => call.url.pathname.endsWith('/me/info/')), false)
})

test('refresh validates both account identifiers, coalesces callers and respects concurrent logout', async t => {
  const mock = await mockPlatform(t)
  const client = new QishuiClient(config)
  const qr = await client.authQrcode()
  const [a1, a2] = await Promise.all([client.authQrcodeStatus(qr), client.authQrcodeStatus(qr)])
  assert.deepEqual(a1, a2)
  const { auth } = a1
  const lists = await client.mePlaylists(auth)
  assert.equal(lists.playlists[0].title, '收藏')
  assert.doesNotMatch(JSON.stringify(lists), /private-/)
  assert.equal((await client.meCollectionMixed(auth)).mixed_collections[0].playlist.id, '7645678901234567890')
  await assert.rejects(client.mePlaylists({ sessionid: 'tfn_missing' }), { status: 401 })
  mock.changedId = 'other'
  await assert.rejects(client.authRefresh(auth), { status: 502, details: { stage: 'refresh_code' } })
  assert.equal(mock.tickets, 1)
  mock.changedId = undefined
  mock.user = 'other'
  await assert.rejects(client.authRefresh(auth), { status: 502, details: { stage: 'me' } })
  mock.user = id
  assert.equal((await client.authMe(auth)).profile.id, id)
  let resume
  mock.wait = new Promise(resolve => { resume = resolve })
  const a = client.authRefresh(auth)
  const b = client.authRefresh(auth)
  await client.authLogout(auth)
  resume()
  await Promise.all([a, b].map(p => assert.rejects(p, { status: 401 })))
  assert.equal(mock.tickets, 3)
  assert.equal(client.carAuth.sessions.size, 0)
})
