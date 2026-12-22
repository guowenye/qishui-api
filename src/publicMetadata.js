const { ValidationError, UpstreamError } = require('./errors')
const { extractResourceIds, boundedPositiveInt } = require('./ids')
const { normalizeTrack, normalizePlaylistDetail, normalizeSearchGroups } = require('./normalizers')
const { maxPageSize } = require('./config')

const ALLOWED_HOST_SUFFIXES = ['douyin.com', 'qishui.com']

function isAllowedHost(hostname) {
  return ALLOWED_HOST_SUFFIXES.some((suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`))
}

function assertAllowedUrl(input) {
  let url
  try {
    url = new URL(input)
  } catch (_) {
    throw new ValidationError('url 不是有效链接')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ValidationError('url 只支持 HTTP/HTTPS')
  if (!isAllowedHost(url.hostname)) throw new ValidationError('url 只允许汽水/抖音域名')
  return url
}

function requireMetadata(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length)
    throw new UpstreamError('上游元数据为空或格式无效', { reason: 'empty_body' })
  if (body.status_code != null && Number(body.status_code) !== 0)
    throw new UpstreamError('上游未返回可用元数据', { status_code: body.status_code })
  return body
}

function requireList(body, key) {
  if (!Array.isArray(requireMetadata(body)[key]))
    throw new UpstreamError('上游缺少结果列表', { reason: 'missing_list', field: key })
  return body
}

// Preserve decimal identifiers verbatim. A rounded JS number cannot be recovered.
function resourceId(input, kind) {
  if (typeof input === 'number' && !Number.isSafeInteger(input))
    throw new ValidationError('长 ID 请使用字符串')
  const value = String(input ?? '').trim()
  if (/^\d+$/.test(value)) return value
  const url = assertAllowedUrl(value)
  const id = extractResourceIds(url.origin + url.pathname + url.search)[kind + '_id']
  if (!id) throw new ValidationError('分享链接未包含对应类型的 ID')
  return id
}

function trackSummary(track) {
  if (!track?.id || !track.name) return null
  const { id, name, album, artists, duration } = track
  return { id, name, album, duration, artists: artists.map(({ id, name }) => ({ id, name })) }
}

function publicTrack(data, expectedId) {
  const track = requireMetadata(data).seo_track?.track
  if (!track?.name || (typeof track.id === 'number' && !Number.isSafeInteger(track.id)) || String(track.id) !== expectedId)
    throw new UpstreamError('公开曲目详情不匹配')
  return trackSummary(normalizeTrack(track))
}

function searchPayload(body) {
  requireMetadata(body)
  const nested = body.data && !Array.isArray(body.data) && typeof body.data === 'object'
  const payload = nested ? body.data : body
  // An explicit refusal must never become a successful empty array or initiate another request.
  for (const extra of [body.extra, nested && payload.extra]) {
    const flag = extra?.empty_search ?? extra?.emptySearch
    if (flag == null || flag === 0 || flag === '0') continue
    const reason = ['1','2'].includes(String(flag)) ? 'search_restricted' : 'search_unavailable'
    throw new UpstreamError('上游未开放本次搜索结果', { reason, retryable: false })
  }
  return requireMetadata(payload)
}

function searchSuggestions(body) {
  const { sugs } = requireList(searchPayload(body), 'sugs')
  return sugs.map(item => {
    if (typeof item?.suggestion !== 'string' || !item.suggestion.trim())
      throw new UpstreamError('搜索建议格式无效', { reason: 'unsupported_items' })
    const type = typeof item.content_type === 'string' ? item.content_type : ''
    // A suggestion can be plain text. Only link to a resource of the declared type.
    const entity = item.entity?.[type]
    const id = type === 'video' ? entity?.video_id ?? entity?.id : entity?.id
    const validId = typeof id === 'string' || Number.isSafeInteger(id)
    return {
      suggestion: item.suggestion,
      content_type: type,
      id: validId && /^\d+$/.test(id) ? String(id) : null,
    }
  })
}

function searchResultField(kind) {
  if (kind === 'mixed') return 'mixed'
  if (['track', 'playlist', 'artist', 'album', 'video', 'user'].includes(kind)) return kind + 's'
  throw new ValidationError('不支持的搜索类型')
}

function searchGroups(body, kind = 'mixed') {
  const payload = searchPayload(body)
  let groups = payload.result_groups ?? payload.resultGroups
  const list = kind === 'track' ? 'tracks' : kind === 'playlist' ? 'playlists' : null
  if (groups == null && list && Array.isArray(payload[list])) {
    groups = [{data: payload[list].map(value => ({entity:{[kind]:value}}))}]
  }
  if (!Array.isArray(groups) || groups.some(g => !Array.isArray(g?.data))) {
    throw new UpstreamError('搜索响应缺少结果列表', {reason:'missing_list'})
  }
  const result = normalizeSearchGroups({result_groups:groups})
  const items = result[searchResultField(kind)]
  if (!items?.length && groups.some(g => g.data.length))
    throw new UpstreamError('搜索结果不含可识别的条目', {reason:'unsupported_items'})
  return {
    ...result,
    pages: groups.map(g => ({
      group_id: String(g.id ?? ''),
      has_more: [true, 1, '1', 'true'].includes(g.has_more ?? g.hasMore),
      next_cursor: String(g.next_cursor ?? g.nextCursor ?? ''),
    })),
  }
}

function playlistPage(body, expectedId, cursor) {
  const data = requireList(body, 'media_resources')
  if (String(data.playlist?.id) !== expectedId) throw new UpstreamError('歌单 ID 不匹配')
  const more = [true, 1, '1', 'true'].includes(data.has_more)
  const next = String(data.next_cursor ?? '')
  if (more && (!next || next === String(cursor ?? ''))) throw new UpstreamError('歌单分页游标未推进')
  const page = normalizePlaylistDetail(data)
  if (page.media_resources.length !== data.media_resources.length)
    throw new UpstreamError('歌单含无效条目，无法保留位置')
  return { ...page, has_more: more, next_cursor: more ? next : '' }
}

function feedFromPage(page) {
  return {
    source_strategy: 'playlist_detail',
    items: page.media_resources.map(({ track, id, type }) => ({ id, type, track: trackSummary(track) })),
    has_more: page.has_more,
    next_cursor: page.next_cursor,
    next_route: page.has_more ? '/playlist/detail' : null,
  }
}

// Bounded, read-only import. Leave missing tracks in place and never deduplicate by song ID.
async function importPlaylist(client, query, context) {
  const playlist_id = resourceId(query.playlist_id || query.id || query.url, 'playlist')
  const count = boundedPositiveInt(query.count, 30, maxPageSize, 'count')
  const limit = boundedPositiveInt(query.max_pages, 3, 10, 'max_pages')
  const seen = new Set()
  const items = []
  let cursor = String(query.cursor ?? '')
  let playlist
  for (let n = 0; n < limit; n++) {
    seen.add(cursor)
    const page = await client.playlistDetail({ playlist_id, count, cursor }, context)
    const { id, title, count_tracks, cover_url } = page.playlist
    if (!playlist) playlist = { id, title, count_tracks, cover_url }
    if (playlist.count_tracks !== count_tracks) throw new UpstreamError('歌单数量变化，请重新导入')
    for (const resource of page.media_resources) {
      items.push({ resource_id: resource.id, track: trackSummary(resource.track) })
    }
    cursor = page.next_cursor
    if (!page.has_more) break
    if (!cursor || seen.has(cursor)) throw new UpstreamError('歌单分页游标循环')
  }
  const missing = items.filter(item => !item.track).length
  const complete = !query.cursor && !cursor && playlist.count_tracks != null &&
    Number(playlist.count_tracks) === items.length
  return { playlist, items, missing, complete, has_more: !!cursor, next_cursor: cursor }
}

module.exports = {
  requireMetadata, requireList, resourceId, publicTrack, searchGroups, searchSuggestions, searchResultField, playlistPage, feedFromPage, importPlaylist,
}
