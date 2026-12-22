const { createHash, randomBytes, X509Certificate } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { isAbsolute } = require('node:path')
const ticketClient = require('./lunaTicket')
const defaultRegistration = require('./carRegistration')
const { HttpError, UpstreamError, ValidationError } = require('./errors')
const { requireString, boundedPositiveInt } = require('./ids')
const { maxPageSize } = require('./config')
const { requestJson } = require('./http')
const { pickUrl } = require('./normalizers')

const OPEN = 'https://open.douyin.com'
const PLATFORM = '/api/luna/v1/platform'
const TICKET = '/passport/open/get_access_ticket/'
const ME = PLATFORM + '/me/info/'
const ACCESS = 'https://open.qishui.com' + PLATFORM + '/access/code/'
const SCOPE = [
  'user_info', 'luna.openapi.platform.interaction',
  'luna.openapi.platform.me_tab', 'luna.commerce.openapi_platform.vip_info',
].join(',')
const QR_TTL = 300
const now = () => Math.floor(Date.now() / 1000)
const opaque = () => randomBytes(32).toString('base64url')
const valid = value => typeof value === 'string' && value.trim().length > 0

// The OpenSDK returns a deep link used by the native client to launch the
// approval screen. It is metadata for this HTTP API and is never followed on
// the server. Keep the same narrow contract as the APK and reject arbitrary
// schemes or hosts from an upstream response.
function safeQrIndexUrl(value) {
  if (!valid(value)) return ''
  try {
    const url = new URL(value)
    if (url.protocol !== 'aweme:' || url.hostname !== 'authorizedy') return ''
    return url.href
  } catch {
    return ''
  }
}

// Android OpenSDK identifies the caller by the package and DER certificate
// fingerprints. A public signing certificate is sufficient here.
const fingerprint = value => createHash('md5').update(value).digest('hex')

function registrationParams(registration) {
  const { client_key, package_name, certificate_file } = registration
  const app_identity = registration.app_identity || (valid(package_name) && fingerprint(package_name))
  let signature = registration.signature
  if (!signature && certificate_file) {
    try {
      if (!isAbsolute(certificate_file)) throw new Error()
      signature = fingerprint(new X509Certificate(readFileSync(certificate_file)).raw)
    } catch {
      throw unavailable('car_certificate_invalid')
    }
  }
  if (![client_key, app_identity, signature].every(valid)) throw unavailable('car_registration_missing')
  return { client_key, app_identity, signature, package_name: package_name || undefined }
}

// OpenSDK disables host common params on both QR requests. Preserve empty
// fields here since the generic HTTP query builder drops empty strings.
function oauthUrl(stage, registration, state, token) {
  const { client_key, app_identity, signature } = registration
  const params = new URLSearchParams({
    aid: '1128', client_key, scope: SCOPE,
    ...(token ? { token, timestamp: Date.now() } : {}),
    state, next: '', jump_type: 'native', optional_scope_check: '', optional_scope_uncheck: '',
    customize_params: JSON.stringify({ source: 'pc_auth', not_skip_confirm: 'true' }),
    source_from: 'native', device_platform: 'android', app_identity, signature,
  })
  return OPEN + '/oauth/' + stage + '/?' + params
}

function unavailable(reason) {
  return new HttpError(503, 50301, '车机登录配置或票据服务不可用', { reason })
}

function failure(stage, code) {
  const details = { stage }
  if (/^-?\d{1,15}$/.test(String(code))) details.status_code = String(code)
  return new UpstreamError('车机授权未完成', details)
}

function check(stage, code) {
  if (code !== 0 && code !== '0') throw failure(stage, code)
}

// Never propagate SDK errors, response headers, URLs or bodies to the HTTP client.
async function guarded(stage, operation) {
  try {
    return await operation()
  } catch {
    throw failure(stage)
  }
}

class CarAuth {
  constructor({ timeoutMs, registration, mode = 'car' } = {}) {
    this.timeoutMs = timeoutMs
    this.mode = mode
    const custom = {
      client_key: process.env.QISHUI_CAR_CLIENT_KEY,
      package_name: process.env.QISHUI_CAR_PACKAGE_NAME,
      certificate_file: process.env.QISHUI_CAR_CERTIFICATE_FILE,
      app_identity: process.env.QISHUI_CAR_APP_IDENTITY,
      signature: process.env.QISHUI_CAR_APP_SIGNATURE,
    }
    // Never mix a partial custom registration with the public car client.
    this.registration = registration ?? (Object.values(custom).some(valid) ? custom : defaultRegistration)
    this.pending = new Map()
    this.sessions = new Map()
  }

  async request(stage, url, options) {
    const response = await guarded(stage, () =>
      requestJson(url, { ...options, timeoutMs: this.timeoutMs, redirect: 'error' }))
    const body = response.body
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw failure(stage)
    for (const code of [body.err_no, body.error_code, body.data?.error_code]) {
      if (code != null) check(stage, code)
    }
    return response
  }

  async oauth(stage, state, token) {
    const headers = { 'User-Agent': ticketClient.userAgent }
    const { body } = await this.request(stage, oauthUrl(stage, this.registration, state, token), { method: 'GET', headers })
    const data = body.data ?? body
    if (!data || (data.state != null && data.state !== state)) throw failure(stage)
    return data
  }

  async platform(stage, endpoint, { query, body, session, deviceId } = {}) {
    const common = ticketClient.platformParams(session?.deviceId ?? deviceId)
    const url = new URL(endpoint)
    url.search = new URLSearchParams({ ...query, ...common.query })
    const method = body ? 'POST' : 'GET'
    const payload = body ? JSON.stringify(body) : undefined
    const headers = { ...common.headers, 'Content-Type': 'application/json' }
    if (session) {
      const account = await guarded('account_headers', () =>
        ticketClient.accountHeaders({ path: url.pathname, handle: session.handle }))
      Object.assign(headers, account)
    }
    const response = await this.request(stage, url.href, { method, headers, body: payload })
    return response.body
  }

  prune() {
    for (const store of [this.pending, this.sessions]) {
      for (const [key, entry] of store) if (entry.expires <= now()) store.delete(key)
    }
  }

  async create() {
    this.registration = registrationParams(this.registration)
    this.prune()
    if (this.pending.size + this.sessions.size >= 512)
      throw new HttpError(429, 42901, '登录请求过多，请稍后重试')
    const token = opaque()
    const entry = { state: opaque(), expires: now() + QR_TTL }
    this.pending.set(token, entry)
    try {
      const data = await this.oauth('get_qrcode', entry.state)
      if (!valid(data.qrcode) || !valid(data.token)) throw failure('get_qrcode')
      const png = data.qrcode.replace(/^data:image\/png;base64,/, '').replace(/\s/g, '')
      if (!/^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(png)) throw failure('get_qrcode')
      entry.token = data.token
      if (Number.isSafeInteger(data.expire_time) && data.expire_time > now())
        entry.expires = Math.min(entry.expires, data.expire_time)
      const qrcodeIndexUrl = safeQrIndexUrl(data.qrcode_index_url)
      if (data.qrcode_index_url && !qrcodeIndexUrl) throw failure('get_qrcode')
      return {
        source_strategy: this.mode, scan_app: 'douyin', token, expire_time: entry.expires,
        qrcode: 'data:image/png;base64,' + png,
        ...(qrcodeIndexUrl ? { qrcode_index_url: qrcodeIndexUrl } : {}),
        copywriting: '请使用抖音扫一扫授权登录汽水音乐',
      }
    } catch (error) {
      this.pending.delete(token)
      throw error
    }
  }

  async status(query) {
    const token = requireString(query.token, 'token')
    const entry = this.pending.get(token)
    this.prune()
    if (!entry) throw new ValidationError('二维码已失效或已使用，请重新申请')
    if (entry.expires <= now()) return { source_strategy: this.mode, status: 'expired' }
    // A confirmed code is single-use. Coalesce concurrent polls for the same login.
    if (!entry.poll) entry.poll = this.poll(token, entry).finally(() => { delete entry.poll })
    return entry.poll
  }

  async poll(token, entry) {
    const data = await this.oauth('check_qrcode', entry.state, entry.token)
    const status = entry.expires <= now() ? 'expired' : data.status
    const result = { source_strategy: this.mode, status }
    if (status === 'new' || status === 'scanned') return result
    try {
      if (status === 'expired' || status === 'refused') return result
      const code = data.code || data.auth_code
      if (status !== 'confirmed' || !valid(code)) throw failure('check_qrcode')
      const session = await this.exchange(code)
      const profile = await this.profile(session)
      if (session.expires <= now()) throw failure('access_ticket')
      const sessionid = this.mode + '_' + opaque()
      this.sessions.set(sessionid, { ...session, userId: profile.id })
      return { ...result, auth: { sessionid, expire_time: session.expires }, profile }
    } finally {
      this.pending.delete(token)
    }
  }

  async exchange(code, previous) {
    const deviceId = previous?.deviceId ?? ticketClient.deviceId()
    const stage = previous ? 'refresh_code' : 'access_code'
    const responseBody = await this.platform(stage, ACCESS + (previous ? 'refresh/' : 'get/'), {
      deviceId, query: previous ? { access_code: previous.accessCode } : { auth_code: code },
    })
    const body = responseBody.data ?? responseBody
    const openId = body.open_id || body.open_uid || previous?.openId || ''
    if (!valid(body.access_code) || typeof openId !== 'string' ||
        (previous?.openId && previous.openId !== openId)) throw failure(stage)
    const challenge = await guarded('ticket_provider', () =>
      ticketClient.beginTicket({ previous: previous?.handle }))
    const response = await this.request('access_ticket', 'https://open-client.douyin.com' + TICKET, {
      method: 'POST',
      query: { aid: '1128', client_key: this.registration.client_key, device_platform: 'android' },
      headers: { ...challenge.headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_code: body.access_code, open_id: openId }).toString(),
    })
    if (response.body.message != null && response.body.message !== 'success') throw failure('access_ticket')
    const ticket = await guarded('ticket_provider', () => ticketClient.finishTicket({
      context: challenge.context, headers: response.headers, expiresTime: body.expires_time,
    }))
    if (!ticket?.handle || !Number.isSafeInteger(ticket.expiresAt) || ticket.expiresAt <= now())
      throw failure('ticket_provider')
    return {
      handle: ticket.handle, expires: Math.min(ticket.expiresAt, now() + 3600),
      deviceId, accessCode: body.access_code, openId,
    }
  }

  async profile(session) {
    const body = await this.platform('me', OPEN + ME, {
      session, body: { common_params: session.userId ? { user_id: session.userId } : {} },
    })
    const user = body.data?.my_info
    if (!valid(user?.id) || user.id === '0' || (session.userId && user.id !== session.userId))
      throw failure('me')
    const profile = { id: user.id, nickname: typeof user.nickname === 'string' ? user.nickname : '' }
    profile.is_vip = [true, 1, '1'].includes(user.is_vip)
    const avatar = pickUrl(user.medium_avatar_url || user.avatar_url || user.thumb_avatar_url)
    if (typeof avatar === 'string' && /^https:\/\//i.test(avatar)) profile.avatar_url = avatar
    return profile
  }

  session(query) {
    this.prune()
    const sessionid = requireString(query.sessionid ?? query.session_id, 'sessionid')
    const session = this.sessions.get(sessionid)
    if (!session) throw new HttpError(401, 40101, '车机登录已失效，请重新扫码')
    return { sessionid, session }
  }

  async me(query) {
    const { sessionid, session } = this.session(query)
    const profile = session.refresh ? (await session.refresh).profile : await this.profile(session)
    this.session({ sessionid })
    return { source_strategy: this.mode, profile }
  }

  async library(query, mixed = false) {
    const { sessionid, session } = this.session(query)
    if (session.refresh) await session.refresh
    const current = this.session({ sessionid }).session
    const count = boundedPositiveInt(query.count, 50, maxPageSize, 'count')
    const cursor = query.cursor ?? ''
    if (typeof cursor !== 'string' || cursor.length > 2048) throw new ValidationError('cursor 无效')
    const path = mixed ? '/me/collection/mixed/' : '/me/playlist/'
    const { data } = await this.platform(mixed ? 'collections' : 'playlists', OPEN + PLATFORM + path, {
      session: current, body: {
        count, cursor, common_params: { user_id: current.userId },
        ...(mixed && { item_types: ['playlist', 'album', 'artist'] }),
      },
    })
    this.session({ sessionid })
    const rows = mixed ? data?.mixed_collections ?? data?.collection_list ?? data?.items
      : data?.playlists ?? data?.playlist_list ?? data?.items
    if (!Array.isArray(rows)) throw failure(mixed ? 'collections' : 'playlists')
    const items = rows.map(row => {
      const entity = row?.entity ?? row
      const type = mixed ? entity?.item_type || row?.item_type ||
        ['playlist', 'album', 'artist'].find(k => entity?.[k]) : 'playlist'
      if (!['playlist', 'artist', 'album'].includes(type)) return null
      const item = entity?.[type] ?? entity
      const base = item?.base_info ?? item
      const id = base?.id || entity?.id
      if (!valid(id) && !Number.isSafeInteger(id)) return null
      const name = base?.title || base?.name || ''
      const cover = pickUrl(item?.display_info?.url_cover ?? base?.url_cover ?? base?.cover_url)
      const value = {
        id: String(id), cover_url: typeof cover === 'string' ? cover : '',
        ...(type === 'playlist' ? { title: name, count_tracks: item?.stats?.media_count ??
          item?.resource_cnt?.media_count ?? item?.count_tracks ?? null } : { name }),
      }
      return mixed ? { item_type: type, [type]: value } : value
    }).filter(Boolean)
    if (rows.length && !items.length) throw failure(mixed ? 'collections' : 'playlists')
    return {
      source_strategy: this.mode, [mixed ? 'mixed_collections' : 'playlists']: items,
      total_num: data.total_num ?? data.total ?? items.length,
      has_more: Boolean(data.has_more), next_cursor: String(data.next_cursor ?? data.cursor ?? ''),
    }
  }

  async refresh(query) {
    const { sessionid, session } = this.session(query)
    if (!session.refresh) {
      session.refresh = this.renew(sessionid, session).finally(() => { delete session.refresh })
    }
    return session.refresh
  }

  async renew(sessionid, session) {
    const next = await this.exchange(null, session)
    next.userId = session.userId
    const profile = await this.profile(next)
    // A logout or expiry during the round trip must not resurrect a session.
    if (this.session({ sessionid }).session !== session || next.expires <= now()) throw failure('refresh_code')
    this.sessions.set(sessionid, next)
    return { source_strategy: this.mode, profile, auth: { sessionid, expire_time: next.expires } }
  }

  logout(query) {
    const { sessionid } = this.session(query)
    this.sessions.delete(sessionid)
    return { source_strategy: this.mode, logged_out: true }
  }
}

module.exports = { CarAuth }
