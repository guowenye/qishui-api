const { randomUUID } = require('node:crypto')
const { pinyin } = require('pinyin-pro')
const { ValidationError, UpstreamError } = require('./errors')
const { publicTrack, importPlaylist, searchResultField } = require('./publicMetadata')
const { boundedPositiveInt } = require('./ids')
const { maxPageSize } = require('./config')

const strategy = 'public_candidates'
const ttl = 5 * 60 * 1000

function compact(value) {
  return typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') : ''
}

function romanize(value) {
  return compact(pinyin(value, { toneType: 'none', separator: '' }))
}

// Only expand a pinyin query when a full suggestion reads exactly as entered.
function chineseSpelling(keyword, suggestions) {
  const latin = compact(keyword)
  if (!/^[a-z]{3,64}$/.test(latin)) return ''
  return suggestions.find(({ suggestion }) =>
    typeof suggestion === 'string' && /^\p{Script=Han}{2,24}$/u.test(suggestion) &&
    romanize(suggestion) === latin)?.suggestion || ''
}

function matcher(keyword) {
  const parts = keyword.split(/\s+/).map(compact).filter(Boolean)
  const joined = parts.join('')
  const latin = parts.some(part => /^[a-z]+$/.test(part))
  const forms = text => {
    const name = compact(text)
    return latin && /\p{Script=Han}/u.test(name) ? [name, romanize(name)] : [name]
  }
  return (name, credits = []) => {
    if (typeof name !== 'string' || !name.trim()) return null
    const title = forms(name)
    const artists = credits.flatMap(a => forms(a.name))
    const hit = (score, match) => ({ score, match })
    if (title.includes(joined)) return hit(0, 'title')
    if (artists.some(a => a && title.some(t => t && (t + a === joined || a + t === joined))))
      return hit(0, 'title_artist')
    if (artists.includes(joined)) return hit(1, 'artist')
    const inTitle = part => title.some(t => t.includes(part))
    const inCredits = part => artists.some(a => a.includes(part))
    if (!parts.every(part => inTitle(part) || inCredits(part))) return null
    if (parts.some(inCredits)) return hit(2, parts.some(inTitle) ? 'title_artist' : 'artist')
    // A credit inside "(Cover ...)" or "(原唱 ...)" is not a performing artist.
    const base = forms(name.split(/[(（【\[]|原唱|翻唱|\bcover\b/i)[0])
    if (!parts.every(part => base.some(t => t.includes(part)))) return hit(4, 'title_annotation')
    return hit(3, 'title')
  }
}

function idsFor(suggestions, type) {
  return [...new Set(suggestions.filter(s => s.content_type === type && s.id).map(s => s.id))]
}

async function readPlaylist(client, playlist_id, kind, rank) {
  const playlistOnly = kind === 'playlist'
  const tracks = []
  const seen = new Set()
  let cursor = '', playlist, failed = 0
  // Read past the first page only for a relevant artist collection.
  for (let i = 0; i < 4; i++) {
    seen.add(cursor)
    let page
    try {
      page = await importPlaylist(client, { playlist_id, cursor, max_pages: 1, count: playlistOnly ? 1 : 50 })
    } catch (error) {
      if (!playlist || !(error instanceof UpstreamError)) throw error
      failed++
      break
    }
    if (playlist && playlist.count_tracks !== page.playlist.count_tracks) {
      failed++
      break
    }
    playlist = page.playlist
    if (playlistOnly) break
    const rows = page.items.filter(item => item.track).map(({ track }) => track)
    for (const track of rows) tracks.push({ ...track, origin: 'suggest_playlist', playlist_id })
    if (!page.has_more || !['track', 'mixed'].includes(kind) || !rows.length) break
    if (seen.has(page.next_cursor)) {
      failed++
      break
    }
    if (rows.filter(t => rank(t.name, t.artists)?.match === 'artist').length < rows.length / 2) break
    cursor = page.next_cursor
  }
  return { playlist, tracks, failed }
}

// Anonymous metadata only. Never forward caller cookies to these lookups.
async function collect(client, keyword, kind) {
  if (!compact(keyword)) throw new ValidationError('请提供歌名或歌手名')
  const suggest = q => client.searchSuggest({ q, source_strategy: 'car_suggest' })
  const initial = (await suggest(keyword)).suggestions
  const spelling = chineseSpelling(keyword, initial)
  const rank = matcher(keyword)
  const exactSpelling = spelling && matcher(spelling)
  let failed = 0
  async function additional(q) {
    try {
      return (await suggest(q)).suggestions
    } catch (error) {
      if (!(error instanceof UpstreamError)) throw error
      failed++
      return []
    }
  }
  const translated = spelling ? await additional(spelling) : []
  const suggestions = [...translated, ...initial]
  const matches = new Map()
  function add(type, item, credits) {
    if (!item?.id || (kind !== 'mixed' && kind !== type)) return
    const key = type + ':' + item.id
    if (matches.has(key)) return
    const literal = exactSpelling && exactSpelling(item.name || item.title, credits)
    const hit = literal || rank(item.name || item.title, credits)
    if (!hit) return
    const value = type === 'track' ? { ...item, match_kind: hit.match } : item
    matches.set(key, { score: hit.score, literal: Boolean(literal), entry: { type, [type]: value } })
  }

  // Bound simultaneous requests and keep suggestion order for equal scores.
  async function run(jobs) {
    for (let i = 0; i < jobs.length; i += 3) {
      const batch = await Promise.allSettled(jobs.slice(i, i + 3).map(job => job()))
      for (const result of batch) {
        if (result.status === 'rejected') {
          if (!(result.reason instanceof UpstreamError)) throw result.reason
          failed++
          continue
        }
        failed += result.value.failed || 0
        add('playlist', result.value.playlist)
        for (const track of result.value.tracks) {
          add('track', track, track.artists)
          add('album', track.album)
          for (const artist of track.artists) add('artist', artist)
        }
      }
    }
  }

  if (kind !== 'playlist') {
    await run(idsFor(suggestions, 'track').slice(0, 10).map(id => async () => {
      const data = await client.h5SeoTrack({ track_id: id })
      return { tracks: [{ ...publicTrack(data, id), origin: 'suggest_track' }] }
    }))
  }
  let playlistIds = idsFor(suggestions, 'playlist')
  if (kind === 'track' || kind === 'mixed') {
    const best = [...matches.values()].filter(m => m.entry.track && m.score <= 1)
      .sort((a, b) => Number(b.literal) - Number(a.literal) || a.score - b.score)[0]
    const track = best?.entry.track
    const artist = track?.artists.find(a => rank(a.name)?.score === 0) || track?.artists[0]
    const relevantLists = best?.literal ? idsFor(translated, 'playlist') : playlistIds
    if (artist?.name && artist.name.length <= 48 && (track.match_kind !== 'artist' || relevantLists.length < 2)) {
      const more = await additional(artist.name + ' 歌单')
      playlistIds = [...new Set([...idsFor(more, 'playlist'), ...playlistIds])]
    }
  }
  await run(playlistIds.slice(0, kind === 'playlist' ? 10 : 2)
    .map(id => () => readPlaylist(client, id, kind, rank)))
  if (!matches.size && failed)
    throw new UpstreamError('公开候选详情未能完成核对', { reason: 'candidate_lookup_failed', failed })
  const all = [...matches.values()]
  // Do not mix homophones into a verified Chinese match. Keep the original
  // pinyin results if the suggested spelling yielded no matching metadata.
  const resolved = all.some(item => item.literal)
  const entries = all.filter(item => !resolved || item.literal)
    .sort((a, b) => a.score - b.score).map(item => item.entry)
  return { entries, failed, matchedKeyword: resolved ? spelling : keyword }
}

function formatPage(kind, entries) {
  if (kind !== 'mixed') return { [searchResultField(kind)]: entries.map(entry => entry[kind]) }
  const result = { mixed: entries, tracks: [], artists: [], albums: [], playlists: [], videos: [], users: [] }
  for (const entry of entries) result[searchResultField(entry.type)].push(entry[entry.type])
  return result
}

class PublicSearch {
  constructor() {
    this.snapshots = new Map()
  }

  async page(client, query, keyword, kind) {
    const count = boundedPositiveInt(query.count, 20, maxPageSize, 'count')
    const cursor = query.cursor ?? query.offset ?? ''
    if (typeof cursor !== 'string' && cursor !== 0) throw new ValidationError('公开候选游标必须是字符串')
    const now = Date.now()
    for (const [key, value] of this.snapshots) {
      if (value.expires <= now) this.snapshots.delete(key)
    }
    let snapshot, key, offset = 0
    if (cursor && cursor !== '0') {
      const match = /^pub\.([a-f0-9-]{36})\.([1-9]\d{0,3})$/.exec(cursor)
      key = match?.[1]
      snapshot = this.snapshots.get(key)
      offset = Number(match?.[2])
      if (!snapshot || snapshot.keyword !== keyword || snapshot.kind !== kind || offset >= snapshot.entries.length)
        throw new ValidationError('公开候选游标无效或已过期，请重新查询首页')
    } else {
      const result = await collect(client, keyword, kind)
      snapshot = { ...result, keyword, kind, expires: Date.now() + ttl }
      if (result.entries.length > count) {
        key = randomUUID()
        if (this.snapshots.size >= 64) this.snapshots.delete(this.snapshots.keys().next().value)
        this.snapshots.set(key, snapshot)
      }
    }
    const entries = snapshot.entries.slice(offset, offset + count)
    const has_more = offset + count < snapshot.entries.length
    const next_cursor = has_more ? 'pub.' + key + '.' + (offset + count) : ''
    return {
      source_strategy: strategy, partial: true, matched_keyword: snapshot.matchedKeyword,
      candidate_count: snapshot.entries.length,
      failed_lookups: snapshot.failed, ...formatPage(kind, entries), has_more, next_cursor,
      pages: [{ group_id: searchResultField(kind), has_more, next_cursor }],
    }
  }
}

module.exports = { PublicSearch, strategy }
