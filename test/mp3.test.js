import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { parseCommand } from '../src/commands.js'
import { extractMp3, ffmpegPath } from '../src/stickers.js'

const run = promisify(execFile)
const url = 'https://x.com/a/status/1'

async function video(seconds, sound = true) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-mp3-'))
  const out = path.join(dir, 'v.mp4')
  await run(ffmpegPath, ['-y', '-f', 'lavfi', '-i', `color=c=red:s=64x64:r=5:d=${seconds}`,
    ...(sound ? ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`] : []), '-pix_fmt', 'yuv420p', out])
  const buffer = await fs.readFile(out)
  await fs.rm(dir, { recursive: true, force: true })
  return buffer
}

test('!mp3: el link antes, después o ninguno', () => {
  for (const t of [`!mp3 ${url}`, `${url} !mp3`, `!MP3\n${url}`, `mira ${url}\n!mp3`]) assert.deepEqual(parseCommand(t), { action: 'mp3', url, explicit: true }, t)
  assert.deepEqual(parseCommand('!mp3'), { action: 'mp3', url: null, explicit: true })
  assert.equal(parseCommand('usa el !mp3'), null)
  assert.equal(parseCommand('!mp34'), null)
  assert.equal(parseCommand(`!s ${url}`).action, 'sticker')
})

test('!mp3: sonido completo hasta 40 s; más largo o sin sonido, no', async () => {
  const { audio, tooLong } = await extractMp3(await video(40))
  assert.equal(tooLong, undefined)
  assert.ok(audio.length > 40 * 20_000, `solo ${audio.length} bytes`) // 192 kbps ≈ 24 KB/s: no se recortó
  assert.ok(audio.toString('latin1', 0, 3) === 'ID3' || audio[0] === 0xff)
  assert.deepEqual(await extractMp3(await video(43)), { tooLong: true })
  assert.equal(await extractMp3(await video(2, false)), null)
})
