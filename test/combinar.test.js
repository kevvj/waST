import { test } from 'node:test'
import assert from 'node:assert'
import path from 'path'
import os from 'os'
import fs from 'fs/promises'
import { execFile } from 'child_process'
import { promisify } from 'util'
import sharp from 'sharp'
import { parseCommand } from '../src/commands.js'
import { videoToSticker, ffmpegPath, MAX_ANIMATED } from '../src/stickers.js'

const all = { long: true, mute: true, whole: true, enlarge: false, removeBg: false, withAudio: false, text: '' }

test('comandos combinados', () => {
  const url = 'https://vt.tiktok.com/abc/'
  for (const t of ['!largo !mudo !full', '!full !largo !mudo', '!largo mudo full', '!largo, mudo y full', '!largo!mudo!full', '!LARGO\n!Mudo !full', '!s !largo !mudo !full']) {
    assert.partialDeepStrictEqual(parseCommand(t), { ...all, url: null }, t)
  }
  for (const t of [`!largo !mudo !full ${url}`, `${url} !largo !mudo !full`, `${url} !largo!mudo!full`, `!largo ${url} !mudo !full`, `!largo ${url} mudo full`]) {
    assert.partialDeepStrictEqual(parseCommand(t), { ...all, url }, t)
  }
  assert.partialDeepStrictEqual(parseCommand('!mudo !texto Hola, mundo'), { mute: true, text: 'Hola, mundo' })
  assert.partialDeepStrictEqual(parseCommand('!texto Hola mundo !mudo !largo'), { mute: true, long: true, text: 'Hola mundo' })
  assert.partialDeepStrictEqual(parseCommand('!largo texto hola'), { long: true, text: 'hola' })
  assert.partialDeepStrictEqual(parseCommand('!sinfondo !zoom'), { removeBg: true, enlarge: true, text: '' })
  assert.partialDeepStrictEqual(parseCommand('!audio !full'), { withAudio: true, whole: true, text: '' })
  // Lo de antes sigue igual.
  assert.partialDeepStrictEqual(parseCommand('!texto mudo'), { mute: false, text: 'mudo' })
  assert.partialDeepStrictEqual(parseCommand('!mudo jaja full'), { mute: true, whole: false, text: '' })
  assert.strictEqual(parseCommand('!stickerazo'), null)
  assert.strictEqual(parseCommand('usa !largo !mudo'), null)
})

test('!largo !mudo !full: 15 s completos, con la forma del video aunque baje la resolución', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-test-'))
  const mp4 = path.join(dir, 'v.mp4')
  // Mucho grano: obliga a bajar la resolución.
  await run(ffmpegPath, ['-y', '-f', 'lavfi', '-i', 'mandelbrot=size=640x360:rate=30', '-vf', 'noise=alls=60:allf=t', '-t', '17', '-pix_fmt', 'yuv420p', mp4], { maxBuffer: 1e7 })
  const input = await fs.readFile(mp4)
  await fs.rm(dir, { recursive: true, force: true })
  const webp = await videoToSticker(input, parseCommand('!largo !mudo !full'))
  const meta = await sharp(webp, { animated: true }).metadata()
  assert.deepStrictEqual([meta.width, meta.pageHeight], [512, 288])
  const total = meta.delay.reduce((a, b) => a + b, 0) / 1000
  assert.ok(total >= 14.5 && total <= 15.5, `dura ${total} s`)
  assert.ok(meta.pages / total < 14, `${meta.pages} cuadros: debió bajar la resolución`)
  assert.ok(webp.length <= MAX_ANIMATED)
})

const run = promisify(execFile)
