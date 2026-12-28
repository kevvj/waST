// Descarga la imagen, GIF o video de un link (Twitter/X, TikTok, Instagram, Reddit, links directos...).

import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import sharp from 'sharp'

const run = promisify(execFile)
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp'
const MAX_BYTES = 16 * 1024 * 1024
const TIMEOUT = 90_000

export class LinkError extends Error {}

// Links escritos sin "https://" (solo de sitios conocidos, para no confundir texto normal con un link).
const BARE = /(^|\s)((?:[\w-]+\.)*(?:tiktok\.com|x\.com|twitter\.com|instagram\.com|reddit\.com|redd\.it|pin\.it|pinterest\.[a-z]{2,3}(?:\.[a-z]{2})?|youtube\.com|youtu\.be|facebook\.com|fb\.watch|tenor\.com|giphy\.com|klipy\.com)\/\S+)/gi
export const withScheme = (text = '') => text.replace(BARE, '$1https://$2')

/** El primer link del texto (con https:// aunque no lo traiga), o null. */
export function findUrl(text = '') {
  const match = withScheme(text).match(/https?:\/\/[^\s<>"]+/i)
  return match ? match[0].replace(/[).,!?]+$/, '') : null
}

// Último link que mandó cada persona en cada chat: si después escribe solo "!s", se usa ese.
const LINK_MS = 2 * 60_000
const lastLinks = new Map()

export function rememberLink(key, text, now = Date.now()) {
  const url = findUrl(text)
  if (url) lastLinks.set(key, { url, expires: now + LINK_MS })
}

/** El link reciente de esa persona (una sola vez), o null. */
export function takeLink(key, now = Date.now()) {
  const last = lastLinks.get(key)
  lastLinks.delete(key)
  return last && last.expires > now ? last.url : null
}

/**
 * Qué hacer con el link de un comando. hasFile: el mensaje trae o cita una imagen o video.
 * soundUrl: en !audio, el link es el sonido de ese archivo. skipQuote: el link reemplaza al archivo citado.
 */
export function linkRoles(command, hasFile, recentUrl = null) {
  if (command?.action !== 'sticker') return { soundUrl: null, skipQuote: false }
  if (command.withAudio) return { soundUrl: hasFile ? command.url || recentUrl : null, skipQuote: false }
  return { soundUrl: null, skipQuote: Boolean(command.url) }
}

/** 'image' | 'gif' | 'video' según el contenido del archivo. */
export async function detectKind(buffer) {
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return 'gif'
  try {
    const meta = await sharp(buffer, { animated: true }).metadata()
    if (['jpeg', 'png', 'webp', 'avif', 'heif', 'tiff'].includes(meta.format) && !(meta.pages > 1)) return 'image'
  } catch {}
  return 'video'
}

async function fetchDirect(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'Mozilla/5.0' }, redirect: 'follow' })
  const type = res.headers.get('content-type') || ''
  if (!res.ok || !/^(image|video)\//.test(type)) return null
  if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) throw new LinkError('El archivo del link pasa de 16 MB.')
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length > MAX_BYTES) throw new LinkError('El archivo del link pasa de 16 MB.')
  return buffer
}

// Twitter/X: la API pública de FxTwitter da el archivo directo (fotos, videos y GIFs);
// yt-dlp falla con los GIF y con los tweets de solo fotos.
async function fetchTweet(url) {
  const match = url.match(/^https?:\/\/(?:www\.|mobile\.)?(?:twitter|x|fxtwitter|vxtwitter|fixupx)\.com\/([^/]+)\/status\/(\d+)/i)
  if (!match) return null
  const res = await fetch(`https://api.fxtwitter.com/${match[1]}/status/${match[2]}`, { signal: AbortSignal.timeout(20_000) })
  if (!res.ok) return null
  const data = await res.json()
  const media = data?.tweet?.media?.all?.[0]
  if (!media?.url) return null
  const buffer = await fetchDirect(media.url)
  return buffer && { buffer, kind: media.type === 'gif' ? 'gif' : null }
}

const BROWSER = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36' }

/** Id de una publicación de fotos de TikTok (".../photo/123"), o null. */
export const tiktokPhotoId = (url) => url.match(/^https?:\/\/(?:[\w-]+\.)?tiktok\.com\/[^?#]*\/photo\/(\d+)/i)?.[1] ?? null

// Publicaciones de fotos de TikTok: yt-dlp no las soporta. La página /video/<id> trae las fotos y la música.
// Los links cortos (vt.tiktok.com, t.co) se siguen para saber a dónde van.
async function fetchTiktokPhoto(url) {
  if (!/^https?:\/\/(?:[\w-]+\.)?(?:tiktok\.com|t\.co)\//i.test(url)) return null
  let id = tiktokPhotoId(url)
  if (!id) {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'curl/8.0' } })
    id = tiktokPhotoId(res.url)
    await res.body?.cancel()
  }
  if (!id) return null
  const res = await fetch(`https://www.tiktok.com/@x/video/${id}`, { signal: AbortSignal.timeout(20_000), headers: BROWSER })
  const json = (await res.text()).match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)<\/script>/s)?.[1]
  if (!json) return null
  const item = JSON.parse(json).__DEFAULT_SCOPE__?.['webapp.video-detail']?.itemInfo?.itemStruct
  const get = async (link) => {
    const r = await fetch(link, { signal: AbortSignal.timeout(30_000), headers: { ...BROWSER, referer: 'https://www.tiktok.com/' } })
    if (!r.ok) return null
    const buffer = Buffer.from(await r.arrayBuffer())
    return buffer.length && buffer.length <= MAX_BYTES ? buffer : null
  }
  for (const link of item?.imagePost?.images?.[0]?.imageURL?.urlList || []) {
    const buffer = await get(link).catch(() => null)
    if (!buffer) continue
    const audio = item.music?.playUrl ? await get(item.music.playUrl).catch(() => null) : null
    return { buffer, kind: 'image', audio }
  }
  return null
}

const PINTEREST = /^https?:\/\/(?:pin\.it|(?:[\w-]+\.)?pinterest\.[a-z]{2,3}(?:\.[a-z]{2})?)\//i

/** De la página de un pin: { gif, images } con la imagen principal (la de og:image), de mejor a peor calidad. */
export function pinMedia(html) {
  const tag = html.match(/<meta[^>]*property="og:image"[^>]*>/i)?.[0]
  const image = tag?.match(/content="(https:\/\/i\.pinimg\.com\/[^"]+)"/i)?.[1]
  const id = image?.match(/\/((?:[0-9a-f]{2}\/){3}[0-9a-f]{32})\./i)?.[1]
  if (!id) return { gif: null, images: image ? [image] : [] }
  const originals = [...new Set(html.match(new RegExp('https://i\\.pinimg\\.com/originals/' + id + '\\.[a-z]+', 'gi')) || [])]
  return { gif: originals.find((u) => /\.gif$/i.test(u)) ?? null, images: [...originals, image] }
}

// Pinterest: yt-dlp solo baja los pines de video; los de GIF e imagen salen de la página.
async function fetchPin(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: BROWSER })
  if (!res.ok) return null
  const { gif, images } = pinMedia(await res.text())
  if (gif) {
    const buffer = await fetchDirect(gif).catch(() => null)
    if (buffer) return buffer
  }
  const video = await ytdlp(url)
  // Si era un video y falló por otra cosa, no se manda la portada quieta.
  if (video || !/No video formats/i.test(lastYtdlpError)) return video
  for (const link of images) {
    const buffer = await fetchDirect(link).catch(() => null)
    if (buffer) return buffer
  }
  return null
}

// Klipy bloquea bots (Cloudflare) y su API prohíbe usarla desde un servidor sin permiso: no se esquiva, se explica.
const KLIPY = /^https?:\/\/(?:[\w-]+\.)?klipy\.com\//i

let lastYtdlpError = '' // para el registro de links que fallan

async function ytdlp(url) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-link-'))
  try {
    await run(YTDLP, [
      '--no-playlist', '--playlist-items', '1', '--no-warnings', '--quiet', '--socket-timeout', '20',
      '--max-filesize', '16M', '-f', 'b[filesize<16M]/b[filesize_approx<16M]/b[height<=720]/b/bv*',
      '-o', path.join(dir, 'archivo.%(ext)s'), '--', url,
    ], { timeout: TIMEOUT, maxBuffer: 5 * 1024 * 1024 })
    const files = (await fs.readdir(dir)).filter((f) => !f.endsWith('.part'))
    if (!files.length) return null
    const buffer = await fs.readFile(path.join(dir, files[0]))
    if (buffer.length > MAX_BYTES) throw new LinkError('El video del link pasa de 16 MB.')
    return buffer
  } catch (err) {
    if (err instanceof LinkError) throw err
    lastYtdlpError = (err.stderr || err.message || '').toString().trim().split('\n').at(-1)
    console.error('yt-dlp no pudo con el link:', lastYtdlpError)
    return null
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/** Devuelve { buffer, kind } o lanza LinkError con un mensaje para el usuario. */
const FAILED_LOG = path.join(process.env.DATA_DIR || 'datos', 'links-fallidos.log')

/** Devuelve { buffer, kind, audio? } (audio: la música de un TikTok de fotos) o lanza LinkError. Los links que fallan quedan anotados para revisarlos. */
export async function downloadLink(url) {
  try {
    lastYtdlpError = ''
    return await downloadLinkInner(url)
  } catch (err) {
    fs.appendFile(FAILED_LOG, `${new Date().toISOString()} ${url} → ${err.message}${lastYtdlpError ? ` (yt-dlp: ${lastYtdlpError})` : ''}\n`).catch(() => {})
    throw err
  }
}

async function downloadLinkInner(url) {
  const tweet = await fetchTweet(url).catch((err) => { if (err instanceof LinkError) throw err; return null })
  if (tweet) return { buffer: tweet.buffer, kind: tweet.kind ?? await detectKind(tweet.buffer) }
  const photo = await fetchTiktokPhoto(url).catch((err) => { console.error('TikTok de fotos falló:', err.message); return null })
  if (photo) return photo
  if (PINTEREST.test(url)) {
    const pin = await fetchPin(url).catch((err) => { if (err instanceof LinkError) throw err; console.error('Pinterest falló:', err.message); return null })
    if (pin) return { buffer: pin, kind: await detectKind(pin) }
  }
  const direct = await fetchDirect(url).catch((err) => { if (err instanceof LinkError) throw err; return null })
  if (!direct && KLIPY.test(url)) throw new LinkError('Klipy no deja que los bots abran sus links. Descarga el GIF y mándamelo con el comando.')
  const buffer = direct ?? (await ytdlp(url))
  if (!buffer) throw new LinkError('No pude sacar nada de ese link. Revisa que sea público y que tenga imagen o video (Instagram a veces pide cuenta).')
  return { buffer, kind: await detectKind(buffer) }
}
