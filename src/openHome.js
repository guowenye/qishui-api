// The application token is independent of every user's signed session.
const { ValidationError, UpstreamError } = require('./errors')
const { requireList } = require('./publicMetadata')
const { pickUrl } = require('./normalizers')
const { deviceId, platformParams } = require('./lunaTicket')
const endpoint = 'https://open.douyin.com/api/luna/v1/platform/feed/song-tab/'
const tokenEndpoint = 'https://open.qishui.com/api/luna/v1/platform/client/token/get/'

function readHomeFeed(body) {
  if (!body || ![0, '0'].includes(body.err_no)) {
    const code = String(body?.err_no ?? '')
    throw new UpstreamError('开放平台未返回成功结果', {
      reason: 'open_api_error',
      ...( /^\d{1,20}$/.test(code) ? { status_code: code } : {} ),
    })
  }
  const data = requireList(body.data, 'items')
  const tracks = []
  for (const item of data.items) {
    const track = item?.entity?.media?.track_entity
    const base = track?.base_info
    if (!base?.id || !base.name || (typeof base.id === 'number' && !Number.isSafeInteger(base.id))) continue
    const info = track.related_info
    const artists = Array.isArray(info?.artist_links) ? info.artist_links : []
    tracks.push({
      id: String(base.id), name: base.name, duration_ms: base.duration_ms ?? null,
      artists: artists.map(a => a?.name || a?.simple_display_name).filter(Boolean),
      album: info?.album_link?.name || '',
      cover_url: pickUrl(track.display_info?.cover_url),
    })
  }
  if (data.items.length && !tracks.length) throw new UpstreamError('首页没有可识别的曲目', {reason:'unsupported_items'})
  return { source_strategy:'open_home', tracks, skipped:data.items.length-tracks.length, has_more:data.has_more === true }
}

async function platformRequest(send, url, device, options) {
  const { headers, query } = platformParams(device)
  if (!options) query.trigger_type = 'cold_start'
  let response
  try {
    response = await send(url + '?' + new URLSearchParams(query), {
      method: options ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { ...headers, 'Content-Type': 'application/json', ...options?.headers },
      body: options?.body,
    })
  } catch {
    throw new UpstreamError('开放平台请求未完成')
  }
  if (!response.ok) throw new UpstreamError('开放平台请求失败', { status: response.status })
  return response.json().catch(() => null)
}

async function homeFeed({count=30, first=true}={}, send=globalThis.fetch) {
  if (!Number.isInteger(count) || count<1 || count>30 || typeof first!=='boolean')
    throw new ValidationError('count 应在 1 到 30 之间，first 应为布尔值')
  const device = deviceId()
  const auth = await platformRequest(send, tokenEndpoint, device)
  if (![0, '0'].includes(auth?.err_no) || typeof auth.client_token !== 'string' || !auth.client_token.trim())
    throw new UpstreamError('开放平台未返回应用令牌', { reason: 'client_token_unavailable' })
  const data = await platformRequest(send, endpoint, device, {
    headers: { 'access-token': auth.client_token },
    body: JSON.stringify({ is_first_request: first, count, played_media: [], common_params: {} }),
  })
  return readHomeFeed(data)
}

module.exports = { homeFeed, readHomeFeed }
if (require.main === module) {
  homeFeed().then(result=>console.log(JSON.stringify({tracks:result.tracks.length,skipped:result.skipped})))
    .catch(err=>{console.error(err.message,err.details || {});process.exitCode=1})
}
