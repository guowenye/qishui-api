const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { constructServer } = require('../server')
const { QishuiClient } = require('../src/qishuiClient')

const id = '7079108541549643812'
const track = {
  base_info: { id, name: '小半', duration_ms: 297240 },
  related_info: { artist_links: [{ id: '2', name: '陈粒' }], album_link: { id: '3', name: '小梦大半' } },
  display_info: { cover_url: { urls: ['https://example.org/'], uri: 'cover' } },
  player_info: { secret: 'omit' },
}
const artist = { base_info: { id: '2', name: '陈粒' } }
const playlist = { base_info: { id: '4', title: '歌单' }, resource_cnt: { track_cnt: 12 } }
const video = { base_info: { video_id: '5', title: '现场', duration_ms: 30, item_type: 'ugc_video' } }
function group(id, entities) {
  return { id, data: entities.map(entity => ({ entity })), has_more: false, next_cursor: '40' }
}

test('default HTTP search uses car POST and keeps the search ID and cursor across local GET and POST', async t => {
  const server = (await constructServer()).listen(0, '127.0.0.1')
  const send = global.fetch
  t.after(() => { global.fetch = send; server.close() })
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/search'
  const sent = []
  global.fetch = async (target, options) => {
    assert.equal(target.origin, 'https://open.douyin.com')
    assert.equal(target.pathname, '/api/luna/v1/platform/search/')
    assert.equal(target.searchParams.get('app_name'), 'luna_music_car')
    assert.equal(target.searchParams.get('version_code'), '101035')
    assert.equal(target.searchParams.has('device_id'), false)
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Cookie, undefined)
    assert.equal(options.headers['X-Helios'], undefined)
    sent.push(JSON.parse(options.body))
    const page = group('tracks', [{ track }])
    if (sent.length === 1) Object.assign(page, { has_more: true, next_cursor: '20' })
    return Response.json({ err_no: 0, data: { extra: { empty_search: 2 }, result_groups: [page] } })
  }
  const first = await send(url + '?keywords=xiaoban&device_id=private&x_helios=private', { headers: { Cookie: 'private' } })
  assert.equal(first.status, 200)
  const { data } = await first.json()
  assert.equal(data.source_strategy, 'car_search_track')
  assert.ok(data.search_id)
  assert.equal(data.next_cursor, '20')
  assert.equal(data.tracks[0].id, id)
  assert.equal(data.tracks[0].artists[0].name, '陈粒')
  assert.equal(data.tracks[0].album.cover_url, 'https://example.org/cover')
  assert.equal(data.tracks[0].duration, 297240)
  assert.doesNotMatch(JSON.stringify(data), /player_info|omit|private/)
  const second = await send(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ q: 'xiaoban', search_id: data.search_id, source_strategy: data.source_strategy, cursor: data.next_cursor }) })
  assert.equal((await second.json()).data.has_more, false)
  assert.deepEqual(sent, ['0', '20'].map(cursor => ({
    common_params: { user_id: '' }, q: 'xiaoban', cursor, search_type: 'track',
    search_method: 'input', search_scene: 'main', scene_name: 'search', search_id: data.search_id, from_search_id: '',
  })))
})

test('car tabs, typed searches, mixed order and suggestion group IDs', async t => {
  const client = new QishuiClient()
  const q = { keyword: '小半' }
  const send = global.fetch
  t.after(() => { global.fetch = send })
  const groups = { artist: group('artists', [{ artist }]), playlist: group('playlists', [{ playlist }]),
    video: group('videos', [{ video }]), all: group('top_results', [{ artist }, { track }, { playlist }]) }
  global.fetch = async (target, options) => {
    const body = JSON.parse(options.body)
    if (target.pathname === '/api/luna/v1/platform/search/sug/') {
      assert.equal(options.method, 'POST')
      assert.ok(body.sug_search_id && body.sug_scene === 'main' && body.q === '小半')
      return Response.json({ err_no: 0, data: { sugs: [id, Number(id)].map(group_id =>
        ({ suggestion: '小半', group_id, content_type: 'track' })) } })
    }
    return Response.json({ err_no: '0', data: { result_groups: [groups[body.search_type]] } })
  }
  const tabs = await client.searchCategories(q)
  assert.deepEqual(tabs.search_category_tabs.map(t => t.search_type), ['all', 'track', 'artist', 'playlist'])
  assert.deepEqual((await client.searchMixed(q)).mixed.map(i => i.type), ['artist', 'track', 'playlist'])
  assert.equal((await client.searchPlaylists(q)).playlists[0].count_tracks, 12)
  assert.equal((await client.keywordSearch('artist', q)).artists[0].name, '陈粒')
  assert.equal((await client.keywordSearch('video', q)).videos[0].id, '5')
  const suggestions = await client.searchSuggest(q)
  assert.equal(suggestions.source_strategy, 'car_suggest')
  assert.deepEqual(suggestions.suggestions.map(s => s.id), [id, null])
})

test('car errors never switch sources and remain distinct from an empty result', async t => {
  const send = global.fetch
  t.after(() => { global.fetch = send })
  const client = new QishuiClient()
  const q = { q: '测试' }
  const calls = []
  let response
  global.fetch = async url => { calls.push(url.hostname); return Response.json(response) }
  await assert.rejects(client.search({ ...q, source_strategy: 'car_search_mixed' }), { status: 400 })
  response = { err_no: 42, err_msg: 'private', data: { result_groups: [] } }
  await assert.rejects(client.search(q), { status: 502, details: { reason: 'car_api_error', status_code: '42' } })
  for (const empty_search of [1, 2]) {
    response = { err_no: 0, data: { extra: { empty_search }, result_groups: [] } }
    await assert.rejects(client.search(q), { details: { reason: 'search_restricted', retryable: false } })
  }
  response = { err_no: 0, data: { result_groups: [] } }
  assert.deepEqual((await client.search(q)).tracks, [])
  assert.deepEqual(calls, Array(4).fill('open.douyin.com'))
  await assert.rejects(client.search({ ...q, source_strategy: 'unavailable' }), { status: 400 })
  assert.equal(calls.length, 4)
})
