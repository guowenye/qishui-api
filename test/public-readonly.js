// Anonymous sample checks. Do not persist responses, URLs, user information or playback data.
for (const key of Object.keys(process.env)) if (key.startsWith('QISHUI_')) delete process.env[key]
const { QishuiClient } = require('../src/qishuiClient')
const c = new QishuiClient({timeoutMs:8000})
c.appHeaders = c.pcHeaders = () => ({'Content-Type':'application/json'})
const track_id='7079108541549643812', playlist_id='7096700219496368135'
const query={track_id,playlist_id,keywords:'小半',count:3}
const results=[]
async function check(name, call, count) {
  try {
    const data = await call()
    const upstream = data?.upstream ?? data?.raw ?? data
    const code = upstream?.status_code
    const n = count(data) || 0
    const status = code ? 'business_error' : n ? 'data' : 'no_sample'
    results.push({name,status,code,n,via:data?.source_strategy})
    return data
  } catch (err) {
    results.push({name,status:err.details?.status_code ? 'business_error' : 'error',code:err.details?.status_code ?? err.details?.status ?? err.code ?? err.name,reason:err.details?.reason})
  }
}
async function main(){
  const radios=await check('radioList',()=>c.radioList(),v=>v.radios.length)
  if(radios?.radios[0]?.id) await check('radioTracks',()=>c.radioTracks({radio_id:radios.radios[0].id,count:3}),v=>v.items.length)
  await check('recommendPlaylists',()=>c.recommendPlaylists({count:3}),v=>v.playlists.length)
  await check('playlistDetail',()=>c.playlistDetail(query),v=>v.media_resources.filter(x=>x.track?.id).length)
  await check('playlistFeedMedia',()=>c.playlistFeedMedia(query),v=>v.items.length)
  await check('feedMode',()=>c.feedMode(),v=>v?.feed_mode_block?.length)
  await check('trackLookup',()=>c.search({track_id}),v=>Number(v.tracks?.[0]?.id===track_id))
  await check('search',()=>c.search({keywords:query.keywords}),v=>v?.tracks?.length)
  await check('searchMixed',()=>c.searchMixed({keywords:query.keywords}),v=>v.mixed.length)
  await check('searchPlaylists',()=>c.searchPlaylists({keywords:query.keywords}),v=>v.playlists.length)
  await check('trackDetail',()=>c.trackDetail(query),v=>Number(v?.track?.id===track_id && !!v.track.name))
  await check('comment',()=>c.comment(query),v=>v.comments.filter(x=>x.content).length)
  await check('songDetail',()=>c.songDetail(query),v=>Number(v.name==='小半' && v.artists.length>0))
  await check('lyric',()=>c.lyric(query),v=>v.lines?.length)
  console.log(JSON.stringify({at:new Date().toISOString(),results},null,2))
}
main().catch(()=>{process.exitCode=1})
