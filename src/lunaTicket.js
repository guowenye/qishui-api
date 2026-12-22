// Each authorization owns a fresh key pair. Only a CSR leaves the process.
const { webcrypto, X509Certificate, randomInt } = require('node:crypto')
require('reflect-metadata')
const { Pkcs10CertificateRequestGenerator, AsnEcSignatureFormatter } = require('@peculiar/x509')

const userAgent = 'LunaOpenSDK/1.0.10'
const base64 = value => Buffer.from(value).toString('base64')

function deviceId() {
  return '7' + Array.from({ length: 18 }, () => randomInt(10)).join('')
}

function platformParams(id) {
  return {
    headers: { 'User-Agent': userAgent },
    query: {
      aid: '765213', app_id: '765213', app_name: 'byte_autoservice_lite',
      version_code: '100010', version_name: '1.0.10', channel: 'bydSong',
      sdk_aid: '753999', caller_name: 'luna_open_sdk', sdk_version_code: '100000100',
      sdk_version_name: '0.0.1', sdk_channel: 'Test',
      device_id: id, did: id, iid: id, vehicle_id: 'qishui-' + id,
      vehicle_type: 'BYD', device_brand: 'BYD', device_type: 'BYD',
      device_platform: 'android', resolution: '1920x1080', os_version: '13', ac: 'wifi',
      _timestamp: Math.floor(Date.now() / 1000), _nonce: randomInt(65536),
    },
  }
}

async function beginTicket({ previous }) {
  if (previous) return {
    context: previous,
    headers: {
      'User-Agent': userAgent, 'bd-ticket-guard-version': '1',
      'bd-ticket-guard-client-cert': previous.certificate,
    },
  }
  const keys = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify'])
  const request = await Pkcs10CertificateRequestGenerator.create({
    keys, name: 'CN=bd-ticket-guard, OU=, O=',
    signingAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
  }, webcrypto)
  return {
    context: { keys },
    headers: {
      'User-Agent': userAgent,
      'bd-ticket-guard-version': '1',
      'bd-ticket-guard-client-csr': base64(request.toString('pem').trimEnd() + '\n'),
    },
  }
}

function expiry(value, now) {
  const n = value == null ? 21600 : Number(value)
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid ticket expiry')
  if (n > 1e10) return Math.floor(n / 1000)
  return n > 1e9 ? n : now + n
}

async function finishTicket({ context: { keys, certificate: priorCert }, headers, expiresTime }) {
  const encoded = headers['bd-ticket-guard-server-data']
  if (typeof encoded !== 'string' || encoded.length > 65536) throw new Error('Missing ticket data')
  const raw = encoded.startsWith('{') ? encoded : Buffer.from(encoded, 'base64').toString('utf8')
  const { ticket, ts_sign, client_cert = priorCert } = JSON.parse(raw)
  if (![ticket, ts_sign, client_cert].every(v => typeof v === 'string' && v.trim()))
    throw new Error('Incomplete ticket data')
  const certificate = client_cert.startsWith('-----BEGIN') ? base64(client_cert) : client_cert
  const cert = new X509Certificate(Buffer.from(certificate, 'base64'))
  const now = Math.floor(Date.now() / 1000)
  const publicKey = await webcrypto.subtle.exportKey('spki', keys.publicKey)
  if (!cert.publicKey.export({ type: 'spki', format: 'der' }).equals(Buffer.from(publicKey)) ||
      Date.parse(cert.validFrom) > Date.now())
    throw new Error('Invalid client certificate')
  return {
    handle: { keys, ticket, ts_sign, certificate },
    expiresAt: Math.min(expiry(expiresTime, now), Math.floor(Date.parse(cert.validTo) / 1000)),
  }
}

async function accountHeaders({ handle, path }) {
  const { keys, ticket, ts_sign, certificate } = handle
  const timestamp = Math.floor(Date.now() / 1000)
  const message = Buffer.from('ticket=' + ticket + '&path=' + path + '&timestamp=' + timestamp)
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, message)
  const req_sign = base64(new AsnEcSignatureFormatter().toAsnSignature(keys.privateKey.algorithm, signature))
  return {
    'access-token': ticket,
    'bd-ticket-guard-version': '1',
    'bd-ticket-guard-client-cert': certificate,
    'bd-ticket-guard-client-data': base64(JSON.stringify({
      ts_sign, req_content: 'ticket,path,timestamp', req_sign, timestamp,
    })),
  }
}

module.exports = { userAgent, deviceId, platformParams, beginTicket, finishTicket, accountHeaders }
