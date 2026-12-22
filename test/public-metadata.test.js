const test = require('node:test')
const assert = require('node:assert/strict')
const { QishuiClient } = require('../src/qishuiClient')
const { parseLyrics, sentencesToLrc, sentencesToTimedLines } = require('../src/lyrics')
const query = { track_id: '7079108541549643812' }
function fixture() {
  const c = new QishuiClient()
  c.getPc = c.getLuna = async () => ({ body: null })
  c.h5SeoTrack = async () => ({
    seo_track: { track: { id: query.track_id, name: '样本', extra: 'omit', artists: [{ name: '歌手', extra: 'omit' }] } },
    comments: { comments: [{ content: 'a' }, { content: 'b' }], count: 9 },
  })
  return c
}
test('track detail uses matching public metadata only', async () => {
  const c = fixture()
  const result = await c.trackDetail(query)
  assert.equal(result.track.id, query.track_id)
  assert.equal(result.source_strategy, 'h5_metadata')
  assert.ok(!JSON.stringify(result).includes('omit'))
  await assert.rejects(c.trackDetail({track_id:'1234567'}), /不匹配/)
})
test('preview never substitutes for new comments or a cursor page', async () => {
  const c = fixture()
  const result = await c.comment({...query,count:1})
  assert.equal(result.comments.length,1)
  assert.equal(result.total,9)
  assert.equal(result.preview,true)
  assert.equal(result.has_more,false)
  await assert.rejects(c.comment({...query,cursor:'1'}))
  await assert.rejects(c.comment({...query,sort_type:'new'}))
  c.getLuna = async () => ({body:{comments:[]}})
  assert.equal((await c.comment({group_id:query.track_id})).preview,undefined)
})
test('empty body, business failure and missing search groups are not successful results', async () => {
  const c = fixture()
  for (const body of [null, {status_info:{}}]) assert.throws(() => searchGroups(body))
  c.h5SeoTrack = async () => ({status_code:1000006})
  await assert.rejects(c.trackDetail(query))
  assert.deepEqual(searchGroups({result_groups:[]}).tracks,[])
})
test('preserve short Chinese lines in timed lyrics', () => {
  const s = [{text:'作词：某人'}, {text:'回家',startMs:1200}]
  assert.equal(sentencesToLrc(s),'[00:01.200]回家')
  assert.equal(sentencesToTimedLines(s).length,1)
})
test('empty playlist feed uses matching first page and a separate cursor namespace', async () => {
  const c = fixture()
  c.postLuna = async path => ({body:path.endsWith('/detail') ? {
    playlist:{id:'12345678'}, media_resources:[{track:{id:'7',name:'歌'}}],
    next_cursor:'abc',has_more:true,
  } : null})
  const q = {playlist_id:'12345678'}
  const page = await c.playlistFeedMedia(q)
  assert.equal(page.next_route,'/playlist/detail')
  assert.equal(page.items[0].track.id,'7')
  await assert.rejects(c.playlistFeedMedia({...q,cursor:'other'}))
  await assert.rejects(c.playlistFeedMedia({playlist_id:'87654321'}))
})
test('surface application rejection codes without returning upstream payloads', async () => {
  const c = fixture()
  c.postLuna = async () => ({body:{status_code:1000006,other:'ignored'}})
  await assert.rejects(c.playlistFeedMedia({playlist_id:'12345678'}), {status:502,details:{status_code:1000006}})
  c.postLuna = async () => ({body:{status_info:{}}})
  await assert.rejects(c.playlistFeedMedia({playlist_id:'12345678'}), /缺少结果列表/)
})
test('raw feed routes reject non-zero business status', async () => {
  const c = fixture()
  c.postLuna = async () => ({ body: { status_code: 1000062, status_info: { status_msg: 'risk' } } })
  await assert.rejects(c.discover(), { status: 502, details: { status_code: 1000062 } })
  await assert.rejects(c.discoverMix(), { status: 502, details: { status_code: 1000062 } })
  await assert.rejects(c.feedMode(), { status: 502, details: { status_code: 1000062 } })
  await assert.rejects(c.feedModeGuidance(), { status: 502, details: { status_code: 1000062 } })
  await assert.rejects(c.radioTracks({ radio_id: 'radio-1' }), { status: 502, details: { status_code: 1000062 } })
})
const { searchGroups, importPlaylist, resourceId } = require('../src/publicMetadata')
test('explicit track links keep 19 digits and never run a keyword query', async () => {
  const c = fixture()
  c.getPc = async () => assert.fail('unexpected PC request')
  const result = await c.search({keywords:'https://music.douyin.com/qishui/share/track?track_id='+query.track_id})
  assert.equal(result.tracks[0].id,query.track_id)
  assert.equal(result.source_strategy,'h5_lookup')
  assert.throws(()=>resourceId(Number(query.track_id),'track'),/字符串/)
  await assert.rejects(c.search({url:'https://music.douyin.com/qishui/share/playlist?playlist_id=1234567'}))
  await assert.rejects(c.search({url:'https://example.com/track/1234567'}))
})
function playlistClient(pages) {
  const c=fixture()
  c.postLuna = async (_, p) => {
    const [items,next,more,total=3] = pages[p.cursor || 'first']
    return {body:{playlist:{id:'7654321',count_tracks:total},media_resources:items.map(id=>
      id ? {id,track:{id,name:'歌',extra:'omit'}} : {id:'missing'}),
      next_cursor:next,has_more:more}}
  }
  return c
}
const playlistQuery={playlist_id:'7654321'}
test('import preserves duplicate positions and placeholders and stops on stale terminal cursor', async () => {
  const c=playlistClient({first:[['1',null],'next',true],next:[['1'],'stale','false']})
  const page=await importPlaylist(c,playlistQuery,{})
  assert.deepEqual(page.items.map(i=>i.track?.id),['1',undefined,'1'])
  assert.equal(page.complete,true)
  assert.equal(page.missing,1)
  assert.equal(page.next_cursor,'')
  assert.ok(!JSON.stringify(page).includes('omit'))
})
test('bounded import returns a resume cursor and rejects looping or inconsistent pages', async () => {
  const c=playlistClient({first:[['1'],'a',true],a:[['2'],'b',true],b:[['3'],'a',true]})
  const page=await importPlaylist(c,{...playlistQuery,max_pages:1},{})
  assert.equal(page.complete,false)
  assert.equal(page.next_cursor,'a')
  await assert.rejects(importPlaylist(c,playlistQuery,{}),/循环/)
  const changed=playlistClient({first:[['1'],'a',true],a:[['2'],'',false,4]})
  await assert.rejects(importPlaylist(changed,playlistQuery,{}),/数量变化/)
})

test('karaoke offsets are relative to line start; no character is lost',()=>{
  const data=parseLyrics('[1200,800]<0,320,0>回<400,400,0>家')
  assert.equal(data.lrc,'[00:01.200]回家')
  assert.equal(data.lines[0].end_ms,2000)
  assert.deepEqual(data.lines[0].words[1],{text:'家',start_ms:1600,end_ms:2000})
})
test('plain text and multiple LRC timestamps remain readable',()=>{
  const data=parseLyrics('[00:12.1][00:01.02]回家\r\n[00:05.003]等我')
  assert.deepEqual(data.lines.map(x=>x.start_ms),[1020,5003,12100])
  assert.equal(data.lines[0].end_ms,5003)
  assert.equal(parseLyrics('无时间轴').lrc,'无时间轴')
})
test('explicit restrictions and valid empty results remain distinct', () => {
  for (const kind of ['track','playlist','mixed']) {
    for (const body of [{extra:{empty_search:1}}, {data:{extra:{emptySearch:2},resultGroups:[]}}])
      assert.throws(() => searchGroups(body, kind), {details:{reason:'search_restricted',retryable:false}})
    assert.deepEqual(searchGroups({extra:{empty_search:0},result_groups:[]},kind).pages, [])
  }
})
test('grouped and nested results preserve paging and 19 digit identifiers',async()=>{
  const c=fixture()
  const track={id:query.track_id,name:'样本'}
  const group={id:'songs',data:[{entity:{track}}],nextCursor:'00031',hasMore:true}
  for(const body of [{result_groups:[group]},{data:{resultGroups:[group]}}]){
    const data=searchGroups(body,'track')
    assert.equal(data.tracks[0].id,query.track_id)
    assert.deepEqual(data.pages,[{group_id:'songs',next_cursor:'00031',has_more:true}])
  }
  assert.equal(searchGroups({tracks:[track]},'track').tracks[0].name,'样本')
  assert.throws(()=>searchGroups({result_groups:[{data:[{unrecognized:true}]}]}),{details:{reason:'unsupported_items'}})
})
test('official home feed normalizes metadata without forwarding private response fields',async t=>{
  const {homeFeed,readHomeFeed}=require('../src/openHome')
  await assert.rejects(homeFeed({},async()=>Response.json({err_no:42})),{status:502})
  let did
  const result=await homeFeed({},async (url,request)=>{
    const target = new URL(url)
    if (target.hostname === 'open.qishui.com') {
      did = target.searchParams.get('device_id')
      assert.equal(target.searchParams.get('trigger_type'), 'cold_start')
      assert.equal(request.method, 'GET')
      return Response.json({err_no:0,client_token:'unit-test'})
    }
    assert.equal(target.searchParams.get('device_id'),did)
    assert.equal(request.headers['access-token'],'unit-test')
    assert.equal(new URL(url).hostname,'open.douyin.com')
    assert.equal(request.redirect,'error')
    assert.equal(JSON.parse(request.body).count,30)
    const track_entity={base_info:{id:query.track_id,name:'样本'},related_info:{artist_links:[{name:'歌手'}]},private:'omitted'}
    return Response.json({err_no:0,data:{items:[{}, {entity:{media:{track_entity}}}]}})
  })
  assert.deepEqual(result.tracks[0].artists,['歌手'])
  assert.equal(result.skipped,1)
  assert.ok(!JSON.stringify(result).includes('omitted'))
  assert.throws(()=>readHomeFeed({err_no:42}),{details:{reason:'open_api_error',status_code:'42'}})
})
test('HTTP clients can distinguish blocked searches from valid zero matches',async t=>{
  const {constructServer}=require('../server')
  const server=(await constructServer()).listen(0,'127.0.0.1')
  t.after(()=>server.close())
  await require('node:events').once(server,'listening')
  const send=global.fetch
  t.after(()=>{global.fetch=send})
  const url='http://127.0.0.1:'+server.address().port+'/search/mixed?keywords=test'
  global.fetch=async()=>Response.json({err_no:0,data:{extra:{empty_search:1},result_groups:[]}})
  const error=await send(url)
  assert.equal(error.status,502)
  assert.equal((await error.json()).data.reason,'search_restricted')
  global.fetch=async()=>Response.json({err_no:0,data:{result_groups:[]}})
  const ok=await send(url)
  assert.equal(ok.status,200)
  assert.deepEqual((await ok.json()).data.tracks,[])
})
