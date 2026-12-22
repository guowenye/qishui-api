const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash, X509Certificate } = require('node:crypto')
const { rootCertificates } = require('node:tls')
const { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { QishuiClient } = require('../src/qishuiClient')

const registration = { client_key: 'test-key', app_identity: 'test-app', signature: 'test-signature' }
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const qr = { data: { error_code: 0, qrcode: png, token: 'private+token/=' } }
const confirmed = { data: { error_code: 0, status: 'confirmed', code: 'private+code/=' } }
function upstream(t, ...responses) {
  const send = global.fetch
  const calls = []
  t.after(() => { global.fetch = send })
  global.fetch = async (url, options) => {
    calls.push({ url, ...options })
    const response = responses.shift()
    if (!response) throw new Error('unexpected request')
    return Response.json(response)
  }
  return calls
}

function client(options = {}) {
  return new QishuiClient({ authMode: 'car', carAuth: { registration, ...options } })
}

test('default car registration gets a QR without a local module, rejects invalid state', async t => {
  const calls = upstream(t, qr, { data: { ...confirmed.data, state: 'wrong' } })
  const c = new QishuiClient({ authMode: 'car' })
  const first = await c.authQrcode()
  assert.equal(first.scan_app, 'douyin')
  assert.equal(first.source_strategy, 'car')
  assert.notEqual(first.token, qr.data.token)
  await assert.rejects(c.authQrcodeStatus(first), { status: 502, details: { stage: 'check_qrcode' } })
  const [get, poll] = calls.map(call=>call.url.searchParams)
  assert.ok(get.get('client_key') && get.get('signature') && get.get('state'))
  assert.equal(get.get('state'), poll.get('state'))
  assert.equal(poll.get('token'), qr.data.token)
  assert.match(poll.get('timestamp'), /^\d{13}$/)
  assert.equal(c.carAuth.sessions.size, 0)
})

test('QR deep-link metadata is restricted to the APK approval target', async t => {
  const calls = upstream(t,
    { data: { ...qr.data, qrcode_index_url: 'aweme://authorizedy?token=private-token' } })
  const result = await client().authQrcode()
  assert.equal(result.qrcode_index_url, 'aweme://authorizedy?token=private-token')
  assert.equal(calls.length, 1)

  upstream(t, { data: { ...qr.data, qrcode_index_url: 'https://example.org/redirect' } })
  await assert.rejects(client().authQrcode(), { status: 502, details: { stage: 'get_qrcode' } })
})

test('OpenSDK package and public certificate fingerprints match the registered Android formats', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'car-auth-'))
  const file = join(dir, 'public.pem')
  writeFileSync(file, rootCertificates[0])
  t.after(() => { unlinkSync(file); rmdirSync(dir) })
  const calls = upstream(t, qr)
  await client({ registration: { package_name: 'com.example.test', client_key: 'test-key', certificate_file: file } }).authQrcode()
  const params = calls[0].url.searchParams
  assert.equal(params.get('app_identity'), createHash('md5').update('com.example.test').digest('hex'))
  assert.equal(params.get('signature'), createHash('md5').update(new X509Certificate(rootCertificates[0]).raw).digest('hex'))
})

