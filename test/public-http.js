// Manual end-to-end checks for guest metadata only. No persistent listener.
const assert = require('node:assert/strict')
const { once } = require('node:events')
for (const k of Object.keys(process.env)) if (k.startsWith('QISHUI_')) delete process.env[k]
process.env.DOTENV_CONFIG_QUIET='true'
if (require('node:fs').existsSync('.env')) throw new Error('Run without a local .env')
const { constructServer } = require('../server')
async function main() {
  const server = (await constructServer()).listen(0,'127.0.0.1')
  await once(server,'listening')
  try {
    const request = async (path,query) => {
      const r = await fetch('http://127.0.0.1:'+server.address().port+path+'?'+new URLSearchParams(query))
      const { data,code } = await r.json()
      console.log(path,r.status,code,data?.source_strategy || data?.status_code || data?.reason || '')
      if (!r.ok) assert.equal(r.status, 502, path + ' unexpected HTTP status')
      return r.ok ? data : null
    }
    const q = {track_id:'7079108541549643812', count:3}
    const playlist_id = '7096700219496368135'
    const ids = []
    let cursor = ''
    for (let i=0;i<5;i++) {
      const page = await request('/playlist/detail',{playlist_id,count:10,cursor})
      assert.equal(page.playlist.id,playlist_id)
      ids.push(...page.media_resources.map(item=>item.track.id))
      if(!page.has_more) {
        assert.equal(ids.length,Number(page.playlist.count_tracks))
        break
      }
      assert.ok(page.next_cursor && cursor!==page.next_cursor && i<4)
      cursor=page.next_cursor
    }
    console.log('playlist rows / unique',ids.length,new Set(ids).size)
    const imported = await request('/playlist/import',{url:'https://music.douyin.com/qishui/share/playlist?playlist_id='+playlist_id,count:10})
    assert.ok(imported.complete)
    assert.deepEqual(imported.items.map(item=>item.track?.id),ids)
    const lookup = await request('/search',{url:'https://music.douyin.com/qishui/share/track?track_id='+q.track_id})
    assert.equal(lookup.tracks[0].id,q.track_id)
    assert.ok((await request('/playlist/feed/media',{playlist_id,count:3})).items.length)
    assert.equal((await request('/track/detail',q)).track.id,q.track_id)
    const lyric = await request('/lyric',q)
    assert.match(lyric.lrc,/^\[\d+:\d+\.\d{3}\]/)
    assert.ok(lyric.lines.some(line=>line.words.length))
    console.log('timed lines / words',lyric.lines.length,lyric.lines.flatMap(line=>line.words).length)
    const preview=await request('/comment',q)
    assert.ok(preview.comments.length)
    if(preview.preview) assert.equal(preview.has_more,false)
    const categories = await request('/search/categories', { keywords: 'xiaoban' })
    if (categories) {
      assert.ok(categories.search_category_tabs.some(tab => tab.search_type === 'track'))
      console.log('search tabs', categories.search_category_tabs.length)
    }
    const suggestions = await request('/search/suggest', { keywords: 'xiaoban' })
    assert.equal(suggestions.source_strategy, 'car_suggest')
    const song = suggestions.suggestions.find(s => s.content_type === 'track' && s.id)
    assert.ok(song && typeof song.id === 'string')
    const matched = await request('/track/detail', { track_id: song.id })
    assert.equal(matched.track.id, song.id)
    console.log('suggestions / verified track', suggestions.suggestions.length, matched.track.id)
    for (const keywords of ['小半', 'xiaoban']) {
      const page = await request('/search', { keywords })
      assert.equal(page?.source_strategy, 'car_search_track')
      assert.ok(page?.tracks.some(t => t.id && t.name.includes('小半')))
      console.log('keyword', keywords, page.candidate_count ?? page.tracks.length, page.tracks[0].id)
      if (page.has_more) {
        const next = await request('/search', { keywords, cursor: page.next_cursor,
          source_strategy: page.source_strategy, search_id: page.search_id })
        assert.equal(next.source_strategy, page.source_strategy)
        assert.ok(next.tracks.length && next.next_cursor !== page.next_cursor)
      }
    }
    // Read every local page. The candidate set must remain stable until the final cursor.
    for (const keywords of ['林俊杰', 'chenli']) {
      const singer = { keywords, source_strategy: 'public_candidates', count: 20 }
      const start = await request('/search', singer)
      assert.ok(start?.tracks.length)
      const ids = new Set()
      let page = start, pages = 0
      do {
        pages++
        assert.equal(page.candidate_count, start.candidate_count)
        assert.equal(page.matched_keyword, start.matched_keyword)
        assert.ok(page.tracks.length && pages <= Math.ceil(start.candidate_count / singer.count))
        for (const t of page.tracks) {
          assert.ok(t.id && !ids.has(t.id))
          ids.add(t.id)
          if (keywords === 'chenli' && start.matched_keyword === '陈粒')
            assert.ok([t.name, ...t.artists.map(a => a.name)].some(s => s.includes('陈粒')))
        }
        assert.equal(page.has_more, ids.size < start.candidate_count)
        assert.equal(Boolean(page.next_cursor), page.has_more)
        if (!page.has_more) break
        page = await request('/search', { ...singer, cursor: page.next_cursor })
      } while (page)
      assert.equal(ids.size, start.candidate_count)
      console.log('artist / matched / pages / unique / failed', keywords, start.matched_keyword, pages, ids.size, start.failed_lookups)
    }
    for (const [tab, keywords, field] of [
      ['mixed', '林俊杰', 'mixed'], ['playlist', '周杰伦', 'playlists'],
      ['artist', '陈粒', 'artists'], ['album', '小半', 'albums'],
    ]) {
      const page = await request('/search/' + tab, { keywords, source_strategy: 'public_candidates' })
      assert.ok(page?.partial && page[field]?.length)
      console.log('verified candidates', field, page.candidate_count, 'failed lookups', page.failed_lookups)
    }
    for (const tab of ['mixed', 'playlist', 'artist', 'video', 'album']) {
      const page = await request('/search/' + tab, { keywords: '小半' })
      assert.equal(page?.source_strategy, tab === 'album' ? 'public_candidates' : 'car_search_' + tab)
    }
    assert.ok((await request('/open/home', {count: 3})).tracks.length)
  } finally { server.close() }
}
main().catch(e=>{console.error(e.name,e.code||'failed',e.stack?.split('\n').find(l => l.includes('public-http.js:')) || ''); process.exitCode=1})
