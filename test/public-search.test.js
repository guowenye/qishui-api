const test = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { QishuiClient } = require('../src/qishuiClient')
const { UpstreamError } = require('../src/errors')

const id = '7636860587252172827'
const artist = { id: '10', name: '陈粒' }
const first = { id, name: '小半', artists: [artist], album: { id: '2', name: '小半' }, private: 'omit' }
const publicQuery = { q: '小半', source_strategy: 'public_candidates' }

function fixture() {
  const c = new QishuiClient()
  c.searchSuggest = async (_, context) => {
    assert.equal(context, undefined)
    return { suggestions: [
      { content_type: 'track', id }, { content_type: 'track', id },
      { content_type: 'track', id: '3' }, { content_type: 'playlist', id: '4' },
    ] }
  }
  c.h5SeoTrack = async ({ track_id }, context) => {
    assert.equal(context, undefined)
    return { seo_track: { track: track_id === id ? first : { ...first, id: '3', name: '小步舞曲' } } }
  }
  c.playlistDetail = async ({ playlist_id }, context) => {
    assert.equal(context, undefined)
    return { playlist: { id: playlist_id, title: '陈粒 小半', count_tracks: 2 },
      media_resources: [{ track: first }, { track: { ...first, id: '5', name: '小半 - Live' } }] }
  }
  return c
}

test('guest candidate search ranks pinyin, deduplicates IDs and removes raw fields', async () => {
  const c = fixture()
  const calls = []
  const read = c.h5SeoTrack
  c.h5SeoTrack = async (q, context) => { calls.push(q.track_id); return read(q, context) }
  const result = await c.search({ ...publicQuery, q: 'xiaoban' }, { cookie: 'private' })
  assert.deepEqual(calls, [id, '3'])
  assert.equal(result.source_strategy, 'public_candidates')
  assert.equal(result.partial, true)
  assert.equal(result.failed_lookups, 0)
  assert.deepEqual(result.tracks.map(t => t.id), [id, '5'])
  assert.equal(result.tracks[1].playlist_id, '4')
  assert.doesNotMatch(JSON.stringify(result), /private|omit|raw/)
  const paired = await c.search({ ...publicQuery, q: '陈粒 小半' })
  assert.deepEqual(paired.tracks.map(t => t.id), [id, '5'])
})

test('public cursors page a stable query snapshot and reject cross-query, cross-tab and expired reads', async () => {
  const c = fixture()
  const page = await c.search({ ...publicQuery, count: 1 })
  const cursor = page.next_cursor
  assert.ok(page.has_more && cursor.startsWith('pub.'))
  c.searchSuggest = async () => assert.fail('unexpected network request')
  const next = await c.search({ ...publicQuery, cursor })
  assert.equal(next.has_more, false)
  assert.equal(next.next_cursor, '')
  assert.deepEqual(next.tracks.map(t => t.id), ['5'])
  assert.deepEqual(await c.search({ q: '小半', cursor }), next)
  await assert.rejects(c.search({ ...publicQuery, q: '其他', cursor }), { status: 400 })
  await assert.rejects(c.searchPlaylists({ ...publicQuery, cursor }), { status: 400 })
  await assert.rejects(c.search({ ...publicQuery, cursor: '20' }), { status: 400 })
  await assert.rejects(c.search({ ...publicQuery, cursor: [cursor] }), { status: 400 })
  for (const snapshot of c.publicSearch.snapshots.values()) snapshot.expires = 0
  await assert.rejects(c.search({ ...publicQuery, cursor }), { status: 400 })
})


test('missing details never become a false zero result and a mismatched ID is excluded', async () => {
  const c = fixture()
  c.playlistDetail = async () => { throw new UpstreamError('missing playlist') }
  const partial = await c.search(publicQuery)
  assert.equal(partial.failed_lookups, 1)
  assert.deepEqual(partial.tracks.map(t => t.id), [id])
  c.h5SeoTrack = async () => ({ seo_track: { track: { ...first, id: '999' } } })
  await assert.rejects(c.search(publicQuery), { details: { reason: 'candidate_lookup_failed', failed: 3 } })
  c.searchSuggest = async () => ({ suggestions: [] })
  assert.deepEqual((await c.search(publicQuery)).tracks, [])
})

test('public mixed, artist, album and playlist searches use verified entities without native requests', async () => {
  const c = fixture()
  assert.equal((await c.keywordSearch('album', { q: '小半' })).albums[0].id, '2')
  const mixed = await c.searchMixed(publicQuery)
  assert.deepEqual(mixed.tracks.map(t => t.id), [id, '5'])
  assert.deepEqual(mixed.albums.map(t => t.id), ['2'])
  assert.deepEqual(mixed.playlists.map(t => t.id), ['4'])
  assert.deepEqual((await c.keywordSearch('artist', { ...publicQuery, q: '陈粒' })).artists, [artist])
  assert.equal((await c.keywordSearch('album', publicQuery)).albums[0].name, '小半')
  c.h5SeoTrack = async () => assert.fail('playlist search should not fetch songs')
  assert.equal((await c.searchPlaylists(publicQuery)).playlists[0].title, '陈粒 小半')
  await assert.rejects(c.keywordSearch('video', publicQuery), { status: 400 })
})

test('pinyin resolves to a confirmed spelling and keeps both releases without mixing homophones', async () => {
  const c = fixture()
  const calls = []
  c.searchSuggest = async ({ q }) => {
    calls.push(q)
    if (q === 'chenli') return { suggestions: [
      { content_type: 'artist', suggestion: '陈粒' },
      { content_type: 'track', id: '9' },
      { content_type: 'playlist', id: '7' },
    ] }
    if (q === '陈粒') return { suggestions: [
      { content_type: 'track', id },
      { content_type: 'playlist', id: '8' },
    ] }
    assert.equal(q, '陈粒 歌单')
    return { suggestions: [{ content_type: 'playlist', id: '6' }] }
  }
  c.h5SeoTrack = async ({ track_id }) => ({ seo_track: { track: track_id === id
    ? first : { ...first, id: '9', artists: [{ name: '陈力' }] } } })
  c.playlistDetail = async ({ playlist_id }) => {
    assert.notEqual(playlist_id, '7')
    return { playlist: { id: playlist_id, title: '陈粒' },
      media_resources: [{ track: { ...first, id: '7079108541549643812' } }] }
  }
  const page = await c.search({ ...publicQuery, q: 'chenli', count: 1 })
  assert.equal(page.matched_keyword, '陈粒')
  assert.equal(page.candidate_count, 2)
  const next = await c.search({ ...publicQuery, q: 'chenli', cursor: page.next_cursor })
  assert.equal(next.matched_keyword, '陈粒')
  assert.deepEqual([page.tracks[0].id, next.tracks[0].id], [id, '7079108541549643812'])
  assert.deepEqual(calls, ['chenli', '陈粒', '陈粒 歌单'])
})

test('unconfirmed Chinese spelling cannot discard a verified pinyin result', async () => {
  const c = fixture()
  c.searchSuggest = async ({ q }) => ({ suggestions: q === 'chenli'
    ? [{ content_type: 'artist', suggestion: '陈力' }, { content_type: 'track', id }] : [] })
  const result = await c.search({ ...publicQuery, q: 'chenli' })
  assert.equal(result.matched_keyword, 'chenli')
  assert.equal(result.tracks[0].artists[0].name, '陈粒')
})

test('a reference in a cover title ranks below an actual performing credit', async () => {
  const c = fixture()
  c.searchSuggest = async () => ({ suggestions: ['1', '2'].map(id => ({ content_type: 'track', id })) })
  c.h5SeoTrack = async ({ track_id }) => ({ seo_track: { track: track_id === '1'
    ? { id: '1', name: '晴天 (吉他版) (原唱：周杰伦)', artists: [{ name: '郭衡' }] }
    : { id: '2', name: '晴天', artists: [{ name: '周杰伦' }] } } })
  const result = await c.search({ ...publicQuery, q: '周杰伦 晴天' })
  assert.deepEqual(result.tracks.map(t => [t.id, t.match_kind]), [['2', 'title_artist'], ['1', 'title_annotation']])
  assert.equal(result.tracks[1].artists[0].name, '郭衡')
})

test('artist collections follow sparse cursors, deduplicate and keep earlier results on a late failure', async () => {
  const c = fixture()
  c.searchSuggest = async () => ({ suggestions: [{ content_type: 'playlist', id: '4' }] })
  const calls = []
  c.playlistDetail = async ({ cursor }) => {
    calls.push(cursor)
    if (cursor === '100') throw new UpstreamError('failed page')
    const rows = cursor === '50' ? [first, { ...first, id: '9' }] : [first]
    return { playlist: { id: '4', title: '陈粒', count_tracks: 120 }, has_more: true,
      next_cursor: cursor === '50' ? '100' : '50', media_resources: rows.map(track => ({ track })) }
  }
  const page = await c.search({ ...publicQuery, q: '陈粒' })
  assert.deepEqual(calls, ['', '50', '100'])
  assert.deepEqual(page.tracks.map(t => t.id), [id, '9'])
  assert.equal(page.failed_lookups, 1)
  assert.equal(page.has_more, false)
})

test('playlist expansion is bounded, and does not continue for unrelated results', async () => {
  const c = fixture()
  c.searchSuggest = async () => ({ suggestions: [{ content_type: 'playlist', id: '4' }] })
  let calls = 0
  c.playlistDetail = async () => {
    calls++
    return { playlist: { id: '4', title: '陈粒' }, has_more: true,
      next_cursor: String(calls), media_resources: [{ track: { ...first, id: String(calls) } }] }
  }
  assert.equal((await c.search({ ...publicQuery, q: '陈粒' })).candidate_count, 4)
  assert.equal(calls, 4)
  assert.equal((await c.search(publicQuery)).candidate_count, 1)
  assert.equal(calls, 5)
})

test('a symbol-only title does not turn an artist match into a title-and-artist match', async () => {
  const c = fixture()
  c.searchSuggest = async () => ({ suggestions: [{ content_type: 'track', id }] })
  c.h5SeoTrack = async () => ({ seo_track: { track: { ...first, name: '★' } } })
  const page = await c.search({ ...publicQuery, q: '陈粒' })
  assert.equal(page.tracks[0].match_kind, 'artist')
})
