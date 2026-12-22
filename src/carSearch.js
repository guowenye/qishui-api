const { randomUUID } = require('node:crypto')
const { carPlatformParams } = require('./carPlatform')
const { requestJson } = require('./http')
const { UpstreamError } = require('./errors')
const { requireMetadata, searchGroups, searchSuggestions, searchResultField } = require('./publicMetadata')
const { requireString } = require('./ids')
const { pickUrl } = require('./normalizers')

// com.luna.music.car 1.1.35 uses Luna SDK 1.1.33. The tabs are local to the app.
const tabs = [
  { search_type: 'all', name: '综合' },
  { search_type: 'track', name: '歌曲' },
  { search_type: 'artist', name: '音乐人' },
  { search_type: 'playlist', name: '歌单' },
]

// Only project search metadata. Full results also contain player and account state.
function carItem(item) {
  const entity = item?.entity
  const track = entity?.track
  const base = track?.base_info
  if (base?.id) {
    const album = track.related_info?.album_link
    const links = track.related_info?.artist_links
    return { track: {
      id: base.id, name: base.name, duration_ms: base.duration_ms,
      artists: Array.isArray(links) ? links.map(a => ({
        id: a?.id, name: a?.name || a?.simple_display_name, url_avatar: pickUrl(a?.url_avatar),
      })) : [],
      album: {
        id: album?.id, name: album?.name, release_date: album?.release_date,
        cover_url: pickUrl(track.display_info?.cover_url),
      },
    } }
  }
  const artist = entity?.artist?.base_info
  if (artist?.id) return { artist: { id: artist.id, name: artist.name || artist.simple_display_name } }
  const list = entity?.playlist
  const info = list?.base_info
  if (info?.id) return { playlist: {
    id: info.id, title: info.title, type: info.type, description: info.desc,
    count_tracks: list.resource_cnt?.track_cnt, cover_url: pickUrl(list.display_info?.url_cover),
  } }
  const video = entity?.video?.base_info
  if (video?.video_id) return { video: {
    video_id: video.video_id, title: video.title, duration_ms: video.duration_ms, media_type: video.item_type,
  } }
  return {}
}

function readResults(data, kind, search_id) {
  const groups = data.result_groups
  // The car API also sends 2 on populated pages. Retain refusal handling for empty pages.
  const populated = Array.isArray(groups) && groups.some(g => Array.isArray(g?.data) && g.data.length)
  const extra = populated && [2, '2'].includes(data.extra?.empty_search) ? undefined : data.extra
  const result = searchGroups({
    extra,
    result_groups: Array.isArray(groups) ? groups.map(g => ({
      id: g?.id, has_more: g?.has_more, next_cursor: g?.next_cursor,
      data: Array.isArray(g?.data) ? g.data.map(carItem) : null,
    })) : null,
  }, kind)
  if (kind === 'video') {
    result.videos = result.videos.map(({ id, title, duration, media_type }) => ({ id, title, duration, media_type }))
  }
  const field = searchResultField(kind)
  const items = kind === 'mixed' ? result : { [field]: result[field] }
  const page = kind !== 'mixed' && result.pages.length === 1 ? result.pages[0] : null
  return {
    ...items, pages: result.pages, search_id, source_strategy: 'car_search_' + kind,
    ...(page ? { has_more: page.has_more, next_cursor: page.has_more ? page.next_cursor : '' } : {}),
  }
}

async function carSearch(kind, query, q, timeoutMs) {
  const suggest = kind === 'suggest'
  const path = '/api/luna/v1/platform/search/' + (suggest ? 'sug/' : '')
  const payload = suggest ? {
    sug_scene: 'main',
    sug_search_id: query.sug_search_id ? requireString(query.sug_search_id, 'sug_search_id') : randomUUID(),
  } : {
    search_type: kind === 'mixed' ? 'all' : kind,
    cursor: String(query.cursor ?? query.offset ?? '') || '0',
    search_method: query.search_method ? requireString(query.search_method, 'search_method') : 'input',
    search_id: query.search_id ? requireString(query.search_id, 'search_id') : randomUUID(),
    from_search_id: query.from_search_id ? requireString(query.from_search_id, 'from_search_id') : '',
    search_scene: 'main',
    scene_name: 'search',
  }
  const { body } = await requestJson('https://open.douyin.com' + path, {
    method: 'POST',
    ...carPlatformParams(),
    body: { common_params: { user_id: '' }, q, ...payload },
    timeoutMs,
    redirect: 'error',
  })
  requireMetadata(body)
  if (![0, '0'].includes(body.err_no)) {
    const code = String(body.err_no ?? '')
    throw new UpstreamError('车机搜索未返回成功结果', {
      reason: 'car_api_error',
      ...(/^-?\d{1,20}$/.test(code) ? { status_code: code } : {}),
    })
  }
  const data = requireMetadata(body.data)
  if (!suggest) return readResults(data, kind, payload.search_id)
  const suggestions = searchSuggestions(data).map((item, i) => {
    const id = data.sugs[i].group_id
    if (!item.id && ['track', 'artist', 'playlist', 'album'].includes(item.content_type)
        && (typeof id === 'string' || Number.isSafeInteger(id)) && /^[1-9]\d*$/.test(id))
      return { ...item, id: String(id) }
    return item
  })
  return { suggestions, source_strategy: 'car_suggest' }
}

module.exports = { carSearch, tabs }
