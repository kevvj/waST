import { test } from 'node:test'
import assert from 'node:assert'
import path from 'path'
import os from 'os'
import fs from 'fs/promises'
import { execFile } from 'child_process'
import { promisify } from 'util'
import sharp from 'sharp'
import { parseCommand } from '../src/commands.js'
import { cleanMask } from '../src/background.js'
import { rememberLink, takeLink } from '../src/links.js'
import { imageToSticker, videoToSticker, imageToAnimatedSticker, extractAudio, ffmpegPath, SIZE, MAX_STATIC, MAX_ANIMATED } from '../src/stickers.js'
import { addStickerMetadata, readStickerMetadata, stickerSize } from '../src/webp.js'

const run = promisify(execFile)

test('parseCommand', () => {
  assert.deepStrictEqual(parseCommand('!ayuda'), { action: 'help', explicit: true })
  assert.deepStrictEqual(parseCommand('!cancelar'), { action: 'cancel', explicit: true })
  assert.strictEqual(parseCommand('!help'), null)
  assert.deepStrictEqual(parseCommand('!sticker'), parseCommand('!s'))
  assert.deepStrictEqual(parseCommand('!silencio on'), { action: 'silence', value: true, explicit: true })
  assert.strictEqual(parseCommand('!robar'), null)
  assert.deepStrictEqual(parseCommand('!sticker https://x.com/a'), parseCommand('!s https://x.com/a'))
  assert.partialDeepStrictEqual(parseCommand('!s'), { action: 'sticker', removeBg: false, text: '', mute: false, withAudio: false, explicit: true })
  assert.partialDeepStrictEqual(parseCommand('!full'), { action: 'sticker', whole: true })
  assert.strictEqual(parseCommand('hazme un sticker'), null)
  assert.partialDeepStrictEqual(parseCommand('!sinfondo'), { removeBg: true, text: '' })
  assert.partialDeepStrictEqual(parseCommand('!texto  Hola   mundo '), { removeBg: false, text: 'Hola mundo' })
  assert.partialDeepStrictEqual(parseCommand('!sinfondo jaja'), { removeBg: true, text: 'jaja' })
  assert.partialDeepStrictEqual(parseCommand('!mudo'), { mute: true })
  assert.partialDeepStrictEqual(parseCommand('!audio'), { withAudio: true })
  assert.partialDeepStrictEqual(parseCommand('!texto jaja https://x.com/a/status/1'), { text: 'jaja', url: 'https://x.com/a/status/1' })
  assert.partialDeepStrictEqual(parseCommand('!s'), { url: null })
  for (const t of ['https://vt.tiktok.com/abc/ !s', 'https://vt.tiktok.com/abc/\n!s', 'mira https://vt.tiktok.com/abc/ !s', '!s https://vt.tiktok.com/abc/', '!s vt.tiktok.com/abc/', 'vt.tiktok.com/abc/ !s']) {
    assert.partialDeepStrictEqual(parseCommand(t), { action: 'sticker', url: 'https://vt.tiktok.com/abc/' })
  }
  assert.partialDeepStrictEqual(parseCommand('https://x.com/a/status/1 !texto hola'), { text: 'hola', url: 'https://x.com/a/status/1' })
  assert.partialDeepStrictEqual(parseCommand('https://x.com/a/status/1 !full'), { whole: true })
  assert.strictEqual(parseCommand('usa el comando !s'), null)
  assert.partialDeepStrictEqual(parseCommand('!texto jaja x.com/a/status/1'), { text: 'jaja', url: 'https://x.com/a/status/1' })
  assert.partialDeepStrictEqual(parseCommand('!texto fedex.com/hola'), { text: 'fedex.com/hola', url: null })
  assert.strictEqual(parseCommand('https://x.com/a/status/1 qué risa'), null)
  assert.strictEqual(parseCommand('hola'), null)
  assert.strictEqual(parseCommand(''), null)
  assert.strictEqual(parseCommand('!texto ' + 'a'.repeat(100)).text.length, 40)
})

async function photo() {
  // Imagen con ruido (pesa más que un color plano) para probar la reducción de calidad.
  const w = 1200, h = 800
  const raw = Buffer.alloc(w * h * 3)
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919) % 256
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).jpeg().toBuffer()
}

async function testVideo(withAudio) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-test-'))
  const mp4 = path.join(dir, 'v.mp4')
  const audio = withAudio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=10'] : []
  await run(ffmpegPath, ['-y', '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=30', ...audio, '-t', '10', '-pix_fmt', 'yuv420p', mp4])
  const data = await fs.readFile(mp4)
  await fs.rm(dir, { recursive: true, force: true })
  return data
}

async function checkAnimated(webp, maxSeconds = 6.2) {
  const meta = await sharp(webp, { animated: true }).metadata()
  assert.strictEqual(meta.format, 'webp')
  assert.strictEqual(meta.width, SIZE)
  assert.strictEqual(meta.pageHeight, SIZE)
  assert.ok(meta.pages > 1, 'debe ser animado')
  const seconds = meta.delay.reduce((a, b) => a + b, 0) / 1000
  assert.ok(seconds <= maxSeconds, `dura ${seconds} s`)
  assert.ok(webp.length <= MAX_ANIMATED, `pesa ${webp.length} B`)
  return seconds
}

test('link suelto y después el comando: se usa una vez, solo el propio y por 2 min', () => {
  rememberLink('a', 'mira https://x.com/a/status/1', 0)
  rememberLink('a', 'jaja', 1000)
  assert.strictEqual(takeLink('b', 1000), null)
  assert.strictEqual(takeLink('a', 60_000), 'https://x.com/a/status/1')
  assert.strictEqual(takeLink('a', 60_000), null)
  rememberLink('a', 'https://x.com/a/status/1', 0)
  assert.strictEqual(takeLink('a', 121_000), null)
})

test('imagen → sticker 512x512 dentro del límite, con datos del paquete', async () => {
  const webp = await imageToSticker(await photo(), { text: 'Hola <mundo> & "amigos"' })
  const meta = await sharp(webp).metadata()
  assert.strictEqual(meta.format, 'webp')
  assert.strictEqual(meta.width, SIZE)
  assert.strictEqual(meta.height, SIZE)
  assert.ok(webp.length <= MAX_STATIC, `pesa ${webp.length} B`)

  const tagged = addStickerMetadata(webp, { packName: 'waST', publisher: 'yo' })
  assert.strictEqual(readStickerMetadata(tagged)['sticker-pack-name'], 'waST')
  assert.strictEqual((await sharp(tagged).metadata()).width, SIZE)
})

test('video → sticker animado de máximo 6 s', async () => {
  await checkAnimated(await videoToSticker(await testVideo(false), { text: 'jaja' }))
})

test('audio de un video: Ogg/Opus de máximo 15 s; sin audio → null', async () => {
  const sound = await extractAudio(await testVideo(true))
  assert.ok(sound, 'debe tener audio')
  assert.strictEqual(sound.audio.toString('ascii', 0, 4), 'OggS')
  assert.ok(sound.durationMs > 5000 && sound.durationMs <= 15000, `dura ${sound.durationMs} ms`)
  assert.strictEqual(await extractAudio(await testVideo(false)), null)
})

test('imagen + audio → sticker animado de la duración del audio', async () => {
  const webp = await imageToAnimatedSticker(await photo(), { text: 'hola', seconds: 3 })
  const seconds = await checkAnimated(webp, 3.3)
  assert.ok(seconds >= 2.7, `dura ${seconds} s`)
  addStickerMetadata(webp, { packName: 'waST' })
})

test('video corto + audio largo → se repite el video', async () => {
  const webp = await videoToSticker(await testVideo(false), { seconds: 5 })
  assert.ok(await checkAnimated(webp) >= 4.7)
})

test('quitar fondo con IA', { skip: !process.env.TEST_IA && 'TEST_IA=1 para probarlo (descarga el modelo)' }, async () => {
  // Círculo rojo sobre fondo blanco: tras quitar el fondo, la esquina debe quedar transparente.
  const svg = `<svg width="600" height="600" xmlns="http://www.w3.org/2000/svg"><rect width="600" height="600" fill="white"/><circle cx="300" cy="300" r="200" fill="red"/></svg>`
  const webp = await imageToSticker(await sharp(Buffer.from(svg)).png().toBuffer(), { removeBg: true })
  const { data } = await sharp(webp).raw().toBuffer({ resolveWithObject: true })
  assert.ok(data[3] < 30, `esquina alfa ${data[3]}`)
  assert.ok(data[(256 * SIZE + 256) * 4 + 3] > 200, 'centro opaco')
})

test('imagen ancha → recorte cuadrado desde el centro', async () => {
  // 1000x500: franjas roja y azul a los lados; tras recortar el centro solo debe quedar verde.
  const svg = `<svg width="1000" height="500" xmlns="http://www.w3.org/2000/svg"><rect width="1000" height="500" fill="#0f0"/><rect width="200" height="500" fill="red"/><rect x="800" width="200" height="500" fill="blue"/></svg>`
  const webp = await imageToSticker(await sharp(Buffer.from(svg)).png().toBuffer())
  const { data, info } = await sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.strictEqual(info.width, SIZE)
  for (const x of [2, SIZE / 2, SIZE - 3]) {
    const i = (SIZE / 2 * SIZE + x) * info.channels
    assert.ok(data[i + 1] > 200 && data[i] < 60 && data[i + 2] < 60, `x=${x} no es verde: ${data.subarray(i, i + 4).join(',')}`)
    assert.ok(data[i + 3] > 250, 'sin bordes transparentes')
  }
})

test('video ancho → recorte cuadrado sin bordes', async () => {
  const meta = await sharp(await videoToSticker(await testVideo(false)), { animated: true }).metadata()
  assert.strictEqual(meta.width, SIZE)
  assert.strictEqual(meta.pageHeight, SIZE)
})

test('WebP animado (archivo .webp) → todos los cuadros; recortado con !s, con su forma (sin relleno) con !full', async () => {
  // 8 cuadros de 300x400 a 100 ms (0,8 s), de colores distintos.
  const frames = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    sharp({ create: { width: 300, height: 400, channels: 4, background: { r: i * 30, g: 255 - i * 30, b: 80, alpha: 1 } } }).raw().toBuffer()))
  const input = await sharp(Buffer.concat(frames), { raw: { width: 300, height: 400 * 8, channels: 4, pageHeight: 400 } })
    .webp({ quality: 90, loop: 0, delay: Array(8).fill(100) }).toBuffer()
  for (const whole of [false, true]) {
    const out = await videoToSticker(input, { whole })
    const meta = await sharp(out, { animated: true }).metadata()
    // Recortado: 512x512. Entero: 384x512 (la forma del original, 300x400), sin bordes transparentes.
    assert.strictEqual(meta.width, whole ? 384 : SIZE)
    assert.strictEqual(meta.pageHeight, SIZE)
    assert.strictEqual(meta.pages, 8)
    assert.ok(out.length <= MAX_ANIMATED)
    const { data } = await sharp(out, { page: 0 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    assert.ok(data[(256 * meta.width + 2) * 4 + 3] > 250)
  }
})

test('!largo: video completo aunque pese mucho (con y sin sonido), sin recortar segundos', async () => {
  assert.partialDeepStrictEqual(parseCommand('!largo'), { action: 'sticker', long: true, whole: false })
  assert.partialDeepStrictEqual(parseCommand('https://x.com/a/status/1 !largo'), { long: true, url: 'https://x.com/a/status/1' })
  assert.strictEqual(parseCommand('!s').long, false)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-test-'))
  const mp4 = path.join(dir, 'v.mp4')
  // Fractal con zoom y algo de grano: no cabe en 15 s con calidad normal.
  await run(ffmpegPath, ['-y', '-f', 'lavfi', '-i', 'mandelbrot=size=640x640:rate=30', '-vf', 'noise=alls=8:allf=t', '-t', '17', '-pix_fmt', 'yuv420p', mp4])
  const input = await fs.readFile(mp4)
  await fs.rm(dir, { recursive: true, force: true })
  for (const seconds of [undefined, 15]) {
    const webp = await videoToSticker(input, { long: true, seconds })
    assert.strictEqual(webp.shortenedTo, undefined)
    const meta = await sharp(webp, { animated: true }).metadata()
    assert.deepStrictEqual([meta.width, meta.pageHeight], [SIZE, SIZE])
    const total = meta.delay.reduce((a, b) => a + b, 0) / 1000
    assert.ok(total >= 14.5 && total <= 15.5, `dura ${total} s`)
    assert.ok(webp.length <= MAX_ANIMATED)
  }
})

test('!full: imagen y video anchos sin recortar, con su forma (sin relleno transparente)', async () => {
  const svg = `<svg width="1000" height="500" xmlns="http://www.w3.org/2000/svg"><rect width="1000" height="500" fill="#0f0"/><rect width="200" height="500" fill="red"/></svg>`
  const img = await imageToSticker(await sharp(Buffer.from(svg)).png().toBuffer(), { whole: true })
  const { data, info } = await sharp(img).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.deepStrictEqual([info.width, info.height], [SIZE, 256])
  assert.ok(data[(5 * SIZE + 256) * 4 + 3] > 250, 'arriba lleno')
  assert.deepStrictEqual(stickerSize(img), { width: SIZE, height: 256 })
  const mid = (128 * SIZE + 10) * 4
  assert.ok(data[mid] > 200 && data[mid + 3] > 250, 'se ve la franja roja del borde (no se recortó)')
  const vid = await videoToSticker(await testVideo(false), { whole: true })
  const meta = await sharp(vid, { animated: true }).metadata()
  assert.strictEqual(meta.width, SIZE)
  assert.strictEqual(meta.pageHeight, 288) // 1280x720
  assert.deepStrictEqual(stickerSize(vid), { width: SIZE, height: 288 })
  const { data: f } = await sharp(vid, { page: 0 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.ok(f[(3 * SIZE + 256) * 4 + 3] > 250, 'arriba lleno en el video')
})

test('sticker pequeño (mucho borde transparente) → tamaño normal sin deformar, quieto y animado', async () => {
  // Rectángulo de 100x50 que, en el animado, se mueve 20 px por cuadro: la zona con dibujo es de 140x50.
  const frame = (x) => sharp(Buffer.from(`<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect x="${x}" y="300" width="100" height="50" fill="red"/></svg>`))
  const bounds = async (webp, page = 0) => {
    const { data, info } = await sharp(webp, { page }).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true })
    let l = SIZE, r = 0, t = SIZE, b = 0
    data.forEach((a, i) => { if (a > 128) { const x = i % info.width, y = Math.floor(i / info.width); l = Math.min(l, x); r = Math.max(r, x); t = Math.min(t, y); b = Math.max(b, y) } })
    return { w: r - l + 1, h: b - t + 1 }
  }
  const near = (a, b) => assert.ok(Math.abs(a - b) <= 6, `${a} no es ~${b}`)

  const small = await frame(60).webp().toBuffer()
  const still = await bounds(await imageToSticker(small, { enlarge: true }))
  near(still.w, 483); near(still.h, 242) // casi lleno (3 px de margen) y 2:1, como el original
  near((await bounds(await imageToSticker(small))).w, 100) // !s lo deja como está
  assert.strictEqual(parseCommand('!zoom').enlarge, true)
  assert.strictEqual(parseCommand('!s').enlarge, false)

  const raw = await Promise.all([60, 80, 100].map((x) => frame(x).ensureAlpha().raw().toBuffer()))
  const anim = await sharp(Buffer.concat(raw), { raw: { width: 512, height: 512 * 3, channels: 4, pageHeight: 512 } }).webp({ loop: 0, delay: [100, 100, 100] }).toBuffer()
  assert.ok((await videoToSticker(anim)).equals(anim), '!s no toca el animado')
  const out = await videoToSticker(anim, { enlarge: true })
  const meta = await sharp(out, { animated: true }).metadata()
  // Sale con la forma del dibujo (146x56 con margen → 512 de ancho), no cuadrado.
  assert.deepStrictEqual([meta.width, meta.pages], [SIZE, 3])
  near(meta.pageHeight, 196)
  for (const page of [0, 1, 2]) {
    const { w, h } = await bounds(out, page)
    near(w, 351); near(h, 175) // misma proporción 2:1 en todos los cuadros
  }
  const withSound = await videoToSticker(anim, { seconds: 1, enlarge: true })
  const ws = await sharp(withSound, { animated: true }).metadata()
  assert.ok(ws.width === SIZE && ws.pageHeight < 260, `${ws.width}x${ws.pageHeight}`)
})

test('limpiar la máscara de la IA: lo blanco de adentro se queda, las manchas y el filo del fondo se van', () => {
  // Fondo blanco, marco negro de 20 a 79 relleno de blanco (como una cara), y una mancha suelta que dejó la IA.
  const W = 100, rgba = new Uint8Array(W * W * 4).fill(255), ai = new Uint8Array(W * W)
  for (let y = 20; y < 80; y++) for (let x = 20; x < 80; x++) {
    ai[y * W + x] = 200
    if (x < 26 || x > 73 || y < 26 || y > 73) rgba.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 3)
  }
  for (let y = 20; y < 80; y++) rgba.fill(128, (y * W + 19) * 4, (y * W + 19) * 4 + 3) // filo mezclado con el fondo
  ai[5 * W + 5] = 255
  const alpha = cleanMask(rgba, ai, W, W)
  assert.strictEqual(alpha[50 * W + 50], 255, 'el blanco de adentro se queda')
  assert.strictEqual(alpha[50 * W + 22], 255)
  assert.strictEqual(alpha[5 * W + 5], 0, 'la mancha se va')
  assert.strictEqual(alpha[0], 0)
  assert.ok(alpha[50 * W + 19] > 90 && alpha[50 * W + 19] < 170, 'filo a medias: ' + alpha[50 * W + 19])
  assert.ok(rgba[(50 * W + 19) * 4] < 20, 'sin el blanco del fondo')
})

test('franjas transparentes (como el de los ponis): !zoom las quita y agranda; !full conserva las proporciones reales', async () => {
  // 512x512 con un dibujo de 512x170 en el medio y transparente arriba y abajo.
  const svg = `<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg"><rect y="171" width="512" height="170" fill="#3a6"/></svg>`
  const banded = await sharp(Buffer.from(svg)).webp().toBuffer()
  // !zoom: quita las franjas y el dibujo sale con su forma (ancho 512, alto ~176).
  const zoom = await imageToSticker(banded, { enlarge: true })
  const zm = await sharp(zoom).metadata()
  assert.strictEqual(zm.width, SIZE)
  assert.ok(zm.height > 160 && zm.height < 190, `!zoom: alto ${zm.height}`)
  assert.deepStrictEqual(stickerSize(zoom), { width: zm.width, height: zm.height })
  // !full: NO recorta el transparente; mantiene el cuadro 512x512 con sus proporciones reales.
  const full = await sharp(await imageToSticker(banded, { whole: true })).metadata()
  assert.deepStrictEqual([full.width, full.height], [SIZE, SIZE], '!full conserva el cuadro con sus franjas')
  const plain = await sharp(await imageToSticker(banded)).metadata()
  assert.deepStrictEqual([plain.width, plain.height], [SIZE, SIZE]) // !s no cambia
})
