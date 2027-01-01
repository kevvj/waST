// Conversión de imágenes, videos y audios a stickers WebP de 512x512.

import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import sharp from 'sharp'
import ffmpegStatic from 'ffmpeg-static'
import { removeBackground } from './background.js'

const run = promisify(execFile)
// En el servidor se usa el ffmpeg del sistema si existe (FFMPEG_PATH=ffmpeg); si no, el incluido.
export const ffmpegPath = process.env.FFMPEG_PATH || ffmpegStatic

export const SIZE = 512
export const MAX_STATIC = 100 * 1024 // límite de WhatsApp para stickers estáticos
// Los paquetes de stickers piden 500 KB, pero en los chats llegan y se ven stickers de más de 900 KB.
export const MAX_ANIMATED = 1000 * 1024 // probado 12-dic-2026: hasta 996 KB llega bien; desde ~1 MB el celular lo descarta
export const MAX_SECONDS = 15 // con sonido (en WhatsApp se ven stickers de 12 s y más)
const MAX_SILENT = 6 // sin sonido
const MAX_AUDIO = 256 * 1024
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }

function escapeXml(text) {
  return text.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c])
}

// Texto blanco con borde negro en la parte de abajo, como los stickers clásicos.
export function captionSvg(text) {
  const fontSize = text.length > 22 ? 40 : text.length > 14 ? 52 : 64
  return Buffer.from(`<svg width="${SIZE}" height="${SIZE}" xmlns="http://www.w3.org/2000/svg">
  <text x="50%" y="${SIZE - 28}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="bold"
    font-size="${fontSize}" fill="white" stroke="black" stroke-width="${Math.round(fontSize / 8)}" paint-order="stroke">${escapeXml(text)}</text>
</svg>`)
}

// !zoom (enlarge): si el dibujo ocupa menos de esto del lienzo (el resto es transparente), se agranda hasta llenarlo.
const MIN_FILL = 0.97
// Al estirar un dibujo pequeño las líneas quedan borrosas: se les devuelve algo de nitidez.
const SHARPEN = { sigma: 1.5, m1: 0.5, m2: 2 }
/**
 * Zona con dibujo de una imagen o WebP animado con mucho borde transparente (sumando todos los cuadros, para que
 * no tiemble ni se corte nada), o null si ya tiene buen tamaño. Formato de sharp.extract().
 */
async function smallContent(input) {
  const meta = await sharp(input, { animated: true }).metadata()
  if (!meta.hasAlpha || meta.orientation > 1) return null
  const width = meta.width, height = meta.pageHeight || meta.height
  const { data } = await sharp(input, { animated: true }).ensureAlpha().extractChannel(3).raw().toBuffer({ resolveWithObject: true })
  let left = width, right = -1, top = height, bottom = -1
  for (let i = 0; i < data.length; i++) {
    if (data[i] <= 16) continue // casi transparente: no se ve
    const x = i % width, y = Math.floor(i / width) % height
    if (x < left) left = x
    if (x > right) right = x
    if (y < top) top = y
    if (y > bottom) bottom = y
  }
  if (right < 0) return null
  // Nada que quitar: el dibujo ya llega a los bordes (también vale si solo sobra arriba/abajo o a los lados, como
  // un sticker cuadrado con franjas transparentes: al quitarlas sale con su forma y se ve más grande).
  if (right - left + 1 >= width * MIN_FILL && bottom - top + 1 >= height * MIN_FILL) return null
  // 3 px de margen: sharp escala los cuadros pegados en una tira y, sin él, el borde de uno se mezcla con el siguiente.
  left = Math.max(0, left - 3)
  top = Math.max(0, top - 3)
  right = Math.min(width - 1, right + 3)
  bottom = Math.min(height - 1, bottom + 3)
  return { left, top, width: right - left + 1, height: bottom - top + 1 }
}

// PNG de 512x512 con fondo transparente, sin fondo (opcional) y con texto (opcional).
async function preparePng(input, { removeBg = false, text = '', whole = false, enlarge = false } = {}) {
  const buffer = removeBg ? await removeBackground(input) : input
  // Recorte cuadrado desde el centro: el lado corto se queda y el largo se recorta.
  // Con !full (whole) no se recorta NI se quita el transparente: cabe entera con sus proporciones reales.
  // Con !zoom (enlarge) se quita el borde transparente y se agranda sin deformar ni recortar.
  const box = enlarge ? await smallContent(buffer) : null
  // !full/!zoom sin texto: sale con la forma del dibujo (lado largo de 512), sin relleno. En el celular un sticker
  // no cuadrado se ve con la misma altura que los demás pero más ancho (probado 20-dic-2026 con uno de 200x150).
  const fit = (whole || enlarge) && !text ? { fit: 'inside' }
    : whole || enlarge ? { fit: 'contain', background: TRANSPARENT } : { fit: 'cover', position: 'centre' }
  const source = box ? sharp(buffer).extract(box) : sharp(buffer).rotate()
  let img = source.ensureAlpha().resize(SIZE, SIZE, fit).ensureAlpha()
  if (box && enlarge) img = img.sharpen(SHARPEN)
  if (text) img = sharp(await img.png().toBuffer()).composite([{ input: captionSvg(text) }])
  return img.png().toBuffer()
}

/** Imagen (cualquier formato que lea sharp) → WebP estático de 512x512 con fondo transparente. */
export async function imageToSticker(input, options = {}) {
  const base = await preparePng(input, options)
  for (const quality of [95, 90, 75, 60, 45, 30]) {
    const out = await sharp(base).webp({ quality, alphaQuality: 100 }).toBuffer()
    if (out.length <= MAX_STATIC) return out
  }
  return sharp(base).resize(384, 384, { fit: 'inside' }).webp({ quality: 30 }).toBuffer()
}

async function withTempDir(work) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-'))
  try {
    return await work(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

// Los fps del original se respetan (hasta MAX_FPS): lo que se ajusta para que quepa es la calidad.
// Solo si ni con la calidad mínima cabe: sin sonido se acorta; con sonido, como último recurso, bajan los fps.
// Se usa libwebp (cada cuadro completo). libwebp_anim (solo lo que cambia) dejaba manchas y bloques pegados que no se
// iban (probado 12-dic-2026) y en videos reales pesaba lo mismo o más.
export const MAX_FPS = 20
const QUALITIES = [75, 60, 48, 38, 30, 22, 15, 9, 5, 2]

// (libwebp_anim además junta los cuadros iguales: con imagen fija el sticker dejaba de ser animado.)
// Mínimos para videos (probado 12-dic-2026: q22 ya muestra cuadritos; menos de 15 fps se ve lageado).
const MIN_QUALITY = 30
const MIN_FPS = 15
const MIN_SECS = 5 // si hay que recortar, no menos de esto

// !largo: [fps máximo, calidad, resolución], de mejor a peor. El video va completo y se sacrifica todo lo demás.
const LONG_STEPS = [
  [20, 75, 512], [20, 50, 512], [15, 38, 512], [15, 25, 512], [15, 20, 384], [12, 20, 320], [12, 12, 320],
  [10, 12, 256], [10, 6, 256], [8, 5, 224], [8, 3, 192], [6, 3, 160], [5, 2, 128],
]

async function encodeAnimated(dir, buildArgs, { codec = 'libwebp', fps = 15, canShorten = false, totalSecs = 0, long = false } = {}) {
  const out = path.join(dir, 'sticker.webp')
  const tryOne = async (f, quality, secs, size) => {
    await run(ffmpegPath, ['-y', ...buildArgs(f, secs, size), '-vcodec', codec, '-loop', '0', '-an', '-q:v', String(quality), '-compression_level', '4', out], { maxBuffer: 10 * 1024 * 1024 })
    return fs.readFile(out)
  }
  // !largo: el mejor escalón que quepa con la duración completa (búsqueda binaria: ~4 intentos en vez de 13).
  if (long && totalSecs) {
    let best = null
    for (let lo = 0, hi = LONG_STEPS.length - 1; lo <= hi;) {
      const mid = (lo + hi) >> 1
      const [f, q, size] = LONG_STEPS[mid]
      const data = await tryOne(Math.min(fps, f), q, totalSecs, size)
      if (data.length <= MAX_ANIMATED) { best = data; hi = mid - 1 } else lo = mid + 1
    }
    if (best) return best
    // Ni así cabe: sigue abajo, que lo recorta y avisa.
  }
  // Videos (con duración), en este orden (pedido del usuario):
  // 1) se recortan segundos con calidad y fps completos, hasta MIN_SECS;
  // 2) si con MIN_SECS no cabe, bajan a la vez fps y calidad hasta sus mínimos (MIN_FPS, MIN_QUALITY);
  // 3) último recurso: por debajo de los mínimos.
  // El buffer devuelto lleva .shortenedTo (segundos) si se acortó (el sonido va completo).
  if (totalSecs) {
    const low = Math.min(fps, MIN_FPS)
    const minSecs = Math.min(MIN_SECS, totalSecs)
    const done = (data, secs) => (secs < totalSecs ? Object.assign(data, { shortenedTo: secs }) : data)
    let data = await tryOne(fps, 75, totalSecs)
    if (data.length <= MAX_ANIMATED) return data
    // El peso es casi proporcional a la duración: se calcula cuánto cabe y se ajusta hasta que entre.
    let secs = totalSecs
    while (secs > minSecs) {
      secs = Math.max(minSecs, Math.floor(secs * (MAX_ANIMATED / data.length) * 0.95 * 10) / 10)
      data = await tryOne(fps, 75, secs)
      if (data.length <= MAX_ANIMATED) return done(data, secs)
    }
    const ladder = [[fps, 60], [fps, 48], [low, 48], [low, 38], [low, MIN_QUALITY], [low, 22], [low, 15], [Math.min(low, 12), 15], [Math.min(low, 12), 5]]
      .filter(([f, q], i, all) => i === all.findIndex(([f2, q2]) => f2 === f && q2 === q))
    for (let i = 0; i < ladder.length; i++) {
      data = await tryOne(ladder[i][0], ladder[i][1], minSecs)
      if (data.length <= MAX_ANIMATED) return done(data, minSecs)
      // Cada escalón baja ~10 %: si se pasó por mucho, salta (sin pasar de los mínimos de una).
      const floor = ladder.findIndex(([f, q]) => f === low && q === MIN_QUALITY)
      const ratio = data.length / MAX_ANIMATED
      if (ratio > 1.5 && i < floor - 1) i = floor - 1
      else if (ratio > 1.25) i += 1
    }
    throw new Error('El sticker sigue pesando demasiado incluso con la calidad mínima.')
  }
  for (let i = 0; i < QUALITIES.length; i++) {
    const data = await tryOne(fps, QUALITIES[i], MAX_SILENT)
    if (data.length <= MAX_ANIMATED) return data
    // Si se pasó por mucho, salta escalones (cada intento cuesta tiempo).
    const ratio = data.length / MAX_ANIMATED
    if (ratio > 3) i += 3
    else if (ratio > 2) i += 2
    else if (ratio > 1.4) i += 1
  }
  const last = QUALITIES.at(-1)
  if (canShorten) for (const secs of [4, 3, 2]) {
    const data = await tryOne(fps, last, secs)
    if (data.length <= MAX_ANIMATED) return data
  }
  for (const f of [fps * 0.75, fps * 0.5, 6].filter((f) => f < fps)) {
    const data = await tryOne(Math.round(f), last, canShorten ? 2 : MAX_SILENT)
    if (data.length <= MAX_ANIMATED) return data
  }
  throw new Error('El sticker sigue pesando demasiado incluso con la calidad mínima.')
}

// fps del video según ffmpeg (o null).
async function probe(file) {
  let stderr = ''
  try { ({ stderr } = await run(ffmpegPath, ['-hide_banner', '-i', file], { maxBuffer: 10 * 1024 * 1024 })) } catch (err) { stderr = err.stderr || '' }
  return stderr
}

async function sourceFps(file) {
  const m = (await probe(file)).match(/Video:.*?(\d+(?:\.\d+)?) fps/)
  return m ? Number(m[1]) : null
}

// Duración en segundos según ffmpeg (o null).
async function sourceDuration(file) {
  const m = (await probe(file)).match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/)
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null
}

export const targetFps = (fps) => Math.max(5, Math.min(MAX_FPS, Math.round(fps || 15)))

const scaleFilter = (fps) => `fps=${fps},scale=${SIZE}:${SIZE}:force_original_aspect_ratio=increase,crop=${SIZE}:${SIZE},format=rgba`
// !full: sin recortar; el video cabe entero y lo que sobra queda transparente.
const insideFilter = (fps) => `fps=${fps},scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease,format=rgba`
const wholeFilter = (fps) => `fps=${fps},scale=${SIZE}:${SIZE}:force_original_aspect_ratio=decrease,format=rgba,pad=${SIZE}:${SIZE}:(ow-iw)/2:(oh-ih)/2:color=black@0`

/**
 * Video o GIF → WebP animado de 512x512 (máximo 6 s, o la duración del sonido).
 * seconds: duración exacta (se repite el video si es más corto, para cuadrar con un audio).
 */
/**
 * WebP o GIF animado → sticker de 512x512 con sharp, sin pasar por ffmpeg: conserva todos sus cuadros, tiempos y
 * colores. Recorte cuadrado, o entero con whole (!full). Se hace con sharp a propósito: el ffmpeg 5.1 del servidor,
 * al recodificar un GIF, repetía el movimiento (el sticker salía "duplicado"); sharp da lo mismo en cualquier entorno.
 * Devuelve null si no es WebP/GIF animado o si es más largo que MAX_SECONDS (lo hace videoToSticker).
 */
export async function animatedToSticker(input, { whole = false, enlarge = false } = {}) {
  const isWebp = input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP'
  const isGif = input.toString('ascii', 0, 3) === 'GIF'
  if (!isWebp && !isGif) return null
  const meta = await sharp(input, { animated: true }).metadata()
  const total = (meta.delay || []).reduce((a, b) => a + b, 0)
  if (!(meta.pages > 1) || total > MAX_SECONDS * 1000) return null
  // Un WebP ya listo (512x512 y que cabe) se reusa tal cual; un GIF siempre se recodifica a WebP.
  // Solo !zoom quita el transparente; !full conserva proporciones reales sin recortar.
  const box = enlarge ? await smallContent(input) : null
  const ready = isWebp && (whole ? Math.max(meta.width, meta.pageHeight) === SIZE : meta.width === SIZE && meta.pageHeight === SIZE)
  if (!box && ready && input.length <= MAX_ANIMATED) return input
  const fit = whole || enlarge ? { fit: 'inside' } : { fit: 'cover', position: 'centre' }
  const source = sharp(input, { animated: true, pages: -1 })
  const resized = (box ? source.extract(box) : source).resize(SIZE, SIZE, fit)
  if (box && enlarge) resized.sharpen(SHARPEN)
  for (const quality of [...(box && enlarge ? [90] : []), 80, 70, 60, 50, 40, 30]) {
    const data = await resized.clone().webp({ quality, alphaQuality: 90, effort: 4, loop: 0, delay: meta.delay }).toBuffer()
    if (data.length <= MAX_ANIMATED) return data
  }
  return null
}

export async function videoToSticker(input, { text = '', seconds, whole = false, enlarge = false, long = false } = {}) {
  // WebP o GIF animado sin texto ni sonido: se arma con sharp (por ffmpeg el GIF salía con el movimiento duplicado).
  if (!text && !seconds) {
    const direct = await animatedToSticker(input, { whole, enlarge })
    if (direct) return direct
  }
  // WebP animado (ej. stickers de TikTok): el ffmpeg 5.1 del servidor no lo sabe leer; sharp lo pasa a GIF primero.
  let webpFps = null
  if (input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP') {
    const meta = await sharp(input, { animated: true }).metadata()
    const total = (meta.delay || []).reduce((a, b) => a + b, 0)
    if (meta.pages > 1 && total) webpFps = meta.pages / (total / 1000)
    const box = enlarge ? await smallContent(input) : null
    const source = sharp(input, { animated: true, pages: -1 })
    input = await (box ? source.extract(box) : source).gif().toBuffer()
  }
  if (enlarge) whole = true // nunca se recorta
  return withTempDir(async (dir) => {
    const src = path.join(dir, 'entrada')
    await fs.writeFile(src, input)
    let caption = ''
    if (text) {
      caption = path.join(dir, 'texto.png')
      await sharp(captionSvg(text)).png().toFile(caption)
    }
    const duration = String(Math.min(seconds ?? (long ? MAX_SECONDS : MAX_SILENT), MAX_SECONDS))
    const fps = targetFps(webpFps ?? await sourceFps(src))
    // Duración real: si el video es más corto que el tope y no hay audio que cuadrar, no hace falta acortar nada.
    const srcSecs = seconds ? Number(duration) : Math.min(Number(duration), await sourceDuration(src) || Number(duration))
    return encodeAnimated(dir, (fps, maxSecs, size = SIZE) => {
      // Se acorta (manteniendo calidad y fps) si no cabe; con audio, el audio se recorta igual.
      const d = String(Math.min(Number(duration), maxSecs))
      const args = seconds ? ['-stream_loop', '-1'] : []
      args.push('-t', d, '-i', src)
      // !full sin texto: con la forma del video (sin relleno); con texto, cuadrado para que el texto cuadre.
      let filter = whole ? (caption ? wholeFilter(fps) : insideFilter(fps)) : scaleFilter(fps)
      // Menos detalle (pesa menos) pero el sticker sigue siendo de 512x512.
      // Proporcional: con !full el video no es cuadrado y así no se deforma.
      if (size < SIZE) filter += `,scale=iw*${size}/${SIZE}:ih*${size}/${SIZE},scale=iw*${SIZE}/${size}:ih*${SIZE}/${size}:flags=bicubic`
      if (caption) args.push('-i', caption, '-filter_complex', `[0:v]${filter}[v];[v][1:v]overlay=0:0`)
      else args.push('-vf', filter)
      args.push('-t', d)
      return args
    }, { fps, totalSecs: srcSecs, long })
  })
}

/** Imagen → WebP animado (la imagen quieta durante `seconds`). Los stickers con sonido deben ser animados. */
export async function imageToAnimatedSticker(input, { removeBg = false, text = '', whole = false, enlarge = false, seconds = MAX_SECONDS } = {}) {
  const png = await preparePng(input, { removeBg, text, whole, enlarge })
  return withTempDir(async (dir) => {
    const src = path.join(dir, 'imagen.png')
    await fs.writeFile(src, png)
    const duration = String(Math.min(seconds, MAX_SECONDS))
    // Un cuadro por segundo: la imagen no se mueve, así pesa poco.
    return encodeAnimated(dir, () => ['-loop', '1', '-t', duration, '-i', src, '-vf', 'fps=1,format=rgba', '-t', duration], { codec: 'libwebp' })
  })
}

/**
 * Saca el audio (máximo MAX_SECONDS) como Ogg/Opus mono, el formato de las notas de voz.
 * Devuelve { audio, durationMs } o null si el archivo no tiene sonido.
 */
export async function extractAudio(input) {
  return withTempDir(async (dir) => {
    const src = path.join(dir, 'entrada')
    const out = path.join(dir, 'audio.ogg')
    await fs.writeFile(src, input)
    let stderr
    try {
      // asetpts: hay videos cuyo audio empieza en tiempo negativo; el Ogg salía con los tiempos corridos y
      // WhatsApp mostraba el sticker con sonido pero no lo reproducía.
      ({ stderr } = await run(ffmpegPath, ['-y', '-t', String(MAX_SECONDS), '-i', src, '-map', '0:a:0', '-vn', '-af', 'aresample=48000,asetpts=N/SR/TB', '-ac', '1', '-ar', '48000',
        '-c:a', 'libopus', '-b:a', '64k', '-application', 'audio', '-map_metadata', '-1', '-f', 'ogg', out], { maxBuffer: 10 * 1024 * 1024 }))
    } catch (err) {
      if (/matches no streams|does not contain any stream|Output file .* does not contain/i.test(err.stderr || '')) return null
      throw err
    }
    const audio = await fs.readFile(out)
    if (audio.length < 200) return null
    if (audio.length > MAX_AUDIO) throw new Error('El audio quedó demasiado pesado.')
    // Duración: el último "time=hh:mm:ss.xx" que imprime ffmpeg.
    const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)]
    const last = times.at(-1)
    const durationMs = last ? Math.round(((+last[1]) * 3600 + (+last[2]) * 60 + parseFloat(last[3])) * 1000) : MAX_SECONDS * 1000
    return { audio, durationMs: Math.max(200, Math.min(durationMs, MAX_SECONDS * 1000)) }
  })
}

export const MAX_MP3_SECONDS = 40

/** Sonido completo de un video o audio en MP3 (!mp3). null si no tiene sonido; { tooLong: true } si pasa de 40 s. */
export async function extractMp3(input) {
  return withTempDir(async (dir) => {
    const src = path.join(dir, 'entrada')
    const out = path.join(dir, 'audio.mp3')
    await fs.writeFile(src, input)
    let stderr
    try {
      // Se corta un poco después del límite: basta para saber que se pasa sin convertirlo todo.
      ({ stderr } = await run(ffmpegPath, ['-y', '-i', src, '-t', String(MAX_MP3_SECONDS + 5), '-map', '0:a:0', '-vn',
        '-c:a', 'libmp3lame', '-b:a', '192k', '-map_metadata', '-1', out], { maxBuffer: 10 * 1024 * 1024 }))
    } catch (err) {
      if (/matches no streams|does not contain any stream/i.test(err.stderr || '')) return null
      throw err
    }
    const last = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)].at(-1)
    const seconds = last ? (+last[1]) * 3600 + (+last[2]) * 60 + parseFloat(last[3]) : 0
    // Un segundo de margen: un video "de 40 s" suele durar 40,2.
    if (seconds >= MAX_MP3_SECONDS + 1) return { tooLong: true }
    return { audio: await fs.readFile(out) }
  })
}
