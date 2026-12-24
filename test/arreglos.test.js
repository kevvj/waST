import test from 'node:test'
import assert from 'node:assert'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { extractAudio, videoToSticker, ffmpegPath, MAX_ANIMATED } from '../src/stickers.js'
import { tiktokPhotoId, linkRoles } from '../src/links.js'
import { parseCommand } from '../src/commands.js'
import { worthReacting } from '../src/reactions.js'
import { parseNews, safeQuery, groundedParts, queryFrom, daysBack, cleanParts } from '../src/web.js'

const granules = (b) => {
  const out = []
  for (let p = 0; p + 27 <= b.length && b.toString('latin1', p, p + 4) === 'OggS';) {
    const n = b[p + 26]
    let size = 0
    for (let i = 0; i < n; i++) size += b[p + 27 + i]
    out.push(Number(b.readBigInt64LE(p + 6)))
    p += 27 + n + size
  }
  return out
}

test('audio que empieza en tiempo negativo → Ogg que arranca en 0 (caso "HOLA")', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-t-'))
  const file = path.join(dir, 'v.mkv')
  execFileSync(ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=d=11:r=48000', '-af', 'asetpts=PTS-690', '-c:a', 'aac', '-avoid_negative_ts', 'disabled', file])
  const sound = await extractAudio(await fs.readFile(file))
  await fs.rm(dir, { recursive: true, force: true })
  assert.ok(sound.durationMs > 10500, `dura ${sound.durationMs}`)
  assert.strictEqual(granules(sound.audio)[2] % 960, 0)
})

test('video con sonido de más de 6 s → sticker de esa duración dentro del límite', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-t-'))
  const file = path.join(dir, 'v.mp4')
  execFileSync(ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x320:d=12:r=30', '-pix_fmt', 'yuv420p', file])
  const webp = await videoToSticker(await fs.readFile(file), { seconds: 12 })
  await fs.rm(dir, { recursive: true, force: true })
  assert.ok(webp.length <= MAX_ANIMATED)
})

test('TikTok de fotos', () => {
  assert.strictEqual(tiktokPhotoId('https://www.tiktok.com/@a.b/photo/7694284742786682145?_r=1'), '7694284742786682145')
  assert.strictEqual(tiktokPhotoId('https://www.tiktok.com/@a/video/123'), null)
  assert.strictEqual(tiktokPhotoId('https://otro.com/tiktok.com/@a/photo/123'), null)
})

test('reacciones: lo común no se evalúa', () => {
  for (const t of ['si eso', 'XDDD', 'jajajaja', 'no te cobran por usar la api esa?', 'https://vt.tiktok.com/x/ mira esto', '!s']) assert.strictEqual(worthReacting(t), false, t)
  assert.strictEqual(worthReacting('me caí de la moto y perdí el celular'), true)
})

test('internet: noticias, privacidad y cifras', () => {
  assert.deepStrictEqual(parseNews('<rss><item><title>F&#243;rmula</title><description>a &lt;b&gt;x&lt;/b&gt;</description><pubDate>Mon, 30 Nov 2026 05:39:00 GMT</pubDate></item></rss>').map((n) => [n.title, n.text]), [['Fórmula', 'a x']])
  assert.strictEqual(safeQuery('Kevin cumpleaños', ['Kevin']), null)
  assert.strictEqual(safeQuery('de quién es 3001234567'), null)
  assert.strictEqual(safeQuery('"Real Madrid partido"', ['Kevin', undefined]), 'Real Madrid partido')
  assert.deepStrictEqual(groundedParts(['ganó 3-1', 'ganó 4-1', 'bien'], 'resultado 3-1'), ['ganó 3-1', 'bien'])
})

test('internet: consulta, fechas y limpieza', () => {
  assert.strictEqual(queryFrom('que opinas del partido del barcelona de ayer?'), 'partido barcelona resultado goles')
  assert.strictEqual(queryFrom('ya salio el gta 6?'), 'gta 6 lanzamiento')
  assert.strictEqual(queryFrom('y cómo quedó?'), '')
  assert.ok(daysBack('el partido de ayer') < daysBack('quien gano el mundial'))
  assert.deepStrictEqual(cleanParts(['改进了', 'fue edison el que la patentó primero']), ['fue edison el que la patentó primero'])
  assert.deepStrictEqual(cleanParts(['busqué pero no encontré eso', 'qué mal']), ['busqué pero no encontré eso'])
})

test('link junto al comando respondiendo a un archivo', () => {
  const url = 'https://vt.tiktok.com/ZSGgCkpQ3/'
  // En !audio el link es el sonido (antes se ignoraba y volvía a preguntar).
  for (const c of [`!audio ${url}`, `${url} !audio`]) assert.deepStrictEqual(linkRoles(parseCommand(c), true), { soundUrl: url, skipQuote: false })
  assert.strictEqual(linkRoles(parseCommand('!audio'), true, url).soundUrl, url)
  assert.strictEqual(linkRoles(parseCommand('!audio'), true).soundUrl, null)
  assert.strictEqual(linkRoles(parseCommand(`!audio ${url}`), false).soundUrl, null)
  // En los demás, el link gana sobre el archivo citado.
  for (const c of ['s', 'mudo', 'full', 'zoom', 'texto', 'sinfondo']) assert.strictEqual(linkRoles(parseCommand(`!${c} ${url}`), true).skipQuote, true, c)
  assert.strictEqual(linkRoles(parseCommand('!s'), true, url).skipQuote, false)
})
