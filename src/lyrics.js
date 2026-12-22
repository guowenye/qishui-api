function isMetadataLine(text) {
  const value = String(text || '').trim()
  if (!value) return true
  if (/^(作词|作曲|编曲|制作人|监制|混音|母带|录音|演唱|歌手|艺人)[:：]/.test(value)) return true
  if (/^[\s\-—.*+=|\[\]（）(){}]*$/.test(value)) return true
  if (value === '翻译' || value === '歌词') return true
  return /(歌词|滚动歌词|翻译)?贡献者/.test(value)
}

function formatLrcTime(ms) {
  const value = Math.max(0, Number(ms) || 0)
  const minutes = Math.floor(value / 60000)
  const seconds = Math.floor((value % 60000) / 1000)
  const milliseconds = Math.floor(value % 1000)
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(milliseconds).padStart(3, '0')}`
}

function sentencesToLrc(sentences) {
  if (!Array.isArray(sentences)) return ''
  return sentences
    .map((sentence) => {
      if (!sentence || typeof sentence !== 'object') return ''
      const text = sentence.text || (Array.isArray(sentence.words) ? sentence.words.map((word) => word.text || '').join('') : '')
      if (isMetadataLine(text)) return ''
      const startMs = sentence.startMs ?? sentence.startTime ?? 0
      return `[${formatLrcTime(startMs)}]${String(text).trim()}`
    })
    .filter(Boolean)
    .join('\n')
}

function sentencesToTimedLines(sentences) {
  if (!Array.isArray(sentences)) return []
  return sentences
    .map((sentence) => {
      if (!sentence || typeof sentence !== 'object') return null
      const text = sentence.text || (Array.isArray(sentence.words) ? sentence.words.map((word) => word.text || '').join('') : '')
      if (isMetadataLine(text)) return null
      return {
        text: String(text).trim(),
        start_ms: sentence.startMs ?? sentence.startTime ?? 0,
        end_ms: sentence.endMs ?? sentence.endTime ?? 0,
        words: Array.isArray(sentence.words)
          ? sentence.words.map((word) => ({
              text: word.text || '',
              start_ms: word.startMs ?? word.startTime ?? 0,
              end_ms: word.endMs ?? word.endTime ?? 0,
            }))
          : [],
      }
    })
    .filter(Boolean)
}

// Inline word offsets are relative to the line, not to the beginning of the song.
function parseLyrics(content) {
  const rows = []
  for (const line of String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const timed = /^\[(\d+),(\d+)\](.*)$/.exec(line)
    if (timed) {
      const startMs = Number(timed[1])
      const words = []
      const tag = /<(\d+),(\d+)(?:,\d+)?>/g
      const parts = [...timed[3].matchAll(tag)]
      for (let i = 0; i < parts.length; i++) {
        const token = parts[i]
        const text = timed[3].slice(token.index + token[0].length, parts[i + 1]?.index)
        const at = startMs + Number(token[1])
        if (text) words.push({ text, startMs: at, endMs: at + Number(token[2]) })
      }
      rows.push({ startMs, endMs: startMs + Number(timed[2]), text: timed[3].replace(tag, ''), words })
      continue
    }
    const stamps = line.match(/^(?:\[\d+:\d{2}(?:[.:]\d{1,3})?\])+/)?.[0]
    if (!stamps) continue
    for (const match of stamps.matchAll(/\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g)) {
      const startMs = (Number(match[1]) * 60 + Number(match[2])) * 1000 + Number((match[3] || '').padEnd(3, '0'))
      rows.push({ startMs, text: line.slice(stamps.length) })
    }
  }
  rows.sort((a, b) => a.startMs - b.startMs)
  for (let i = 0; i < rows.length; i++) rows[i].endMs ??= rows[i+1]?.startMs ?? rows[i].startMs
  return {
    lrc: rows.length ? sentencesToLrc(rows) : String(content || ''),
    lines: sentencesToTimedLines(rows),
  }
}

module.exports = {
  parseLyrics,
  isMetadataLine,
  sentencesToLrc,
  sentencesToTimedLines,
}
