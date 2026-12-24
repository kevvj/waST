// Colección de stickers del bot: guarda todos los que le llegan, qué son, cuándo los usa la gente
// y cuáles son sus favoritos para mandarlos como respuesta.

import fs from 'fs/promises'
import path from 'path'
import crypto from 'crypto'
import sharp from 'sharp'
import { withJob } from './queue.js'

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://localhost:11434'
const VISION_MODEL = process.env.VISION_MODEL || 'qwen2.5vl:3b'
const CHAT_MODEL = process.env.CHAT_MODEL || 'qwen2.5:7b-instruct-q4_0'
const DATA_DIR = process.env.DATA_DIR || 'datos'
const DIR = path.join(DATA_DIR, 'stickers')
const INDEX = path.join(DATA_DIR, 'stickers.json')
const MAX_STICKERS = 500
const MAX_CONTEXTS = 4

// { id: { desc, seen, favorite, contexts: [texto], added } }
let book = null

async function load() {
  if (book) return book
  try {
    book = JSON.parse(await fs.readFile(INDEX, 'utf8'))
  } catch {
    book = {}
  }
  return book
}

async function save() {
  await fs.mkdir(DATA_DIR, { recursive: true })
  await fs.writeFile(INDEX, JSON.stringify(book, null, 2))
}

export const stickerId = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 12)

// Sin pedir "el texto que tenga": así lo inventaba aunque no hubiera nada escrito.
const STICKER_PROMPT = 'Describe este sticker en español en UNA frase corta: quién o qué aparece y qué emoción o acción muestra (por ejemplo: muerto de risa, enojado, confundido, bailando, llorando, burlándose). Si hay letras escritas que se leen con claridad, cópialas entre comillas; si no hay letras, no hables de texto. No inventes nada que no se vea.'
const PHOTO_PROMPT = 'Describe esta imagen en una o dos frases en español: qué se ve, quién aparece y qué hace, y el texto que tenga escrito. Si es un meme, explica el chiste.'

/** Describe una imagen con el modelo de visión (primer cuadro si es animada). */
export async function describeImage(buffer, { photo = false, timeoutMs = 240_000 } = {}) {
  const size = photo ? 336 : 288 // pequeñas: la visión en CPU es lenta y no se puede cortar a la mitad
  const png = await sharp(buffer, { pages: 1 }).resize(size, size, { fit: 'inside', background: '#ffffff' }).flatten({ background: '#ffffff' }).png().toBuffer()
  const signal = withJob(timeoutMs)
  // Si algo más importante la corta, se descarga el modelo de visión: es la única forma de que
  // Ollama deje de procesar la imagen y suelte la CPU al instante.
  signal.addEventListener('abort', () => {
    fetch(`${OLLAMA_URL}/api/generate`, { method: 'POST', body: JSON.stringify({ model: VISION_MODEL, keep_alive: 0 }) }).catch(() => {})
  }, { once: true })
  const res = await fetch(`${OLLAMA_URL}/api/generate`, {
    method: 'POST',
    signal,
    body: JSON.stringify({
      model: VISION_MODEL,
      stream: false,
      prompt: photo ? PHOTO_PROMPT : STICKER_PROMPT,
      images: [png.toString('base64')],
      options: { num_predict: photo ? 110 : 70, temperature: 0.2 },
    }),
  })
  if (!res.ok) throw new Error(`visión respondió ${res.status}`)
  return ((await res.json())?.response || '').trim().replace(/\s+/g, ' ').slice(0, 400) || (photo ? 'una foto' : 'un sticker')
}
const describe = (buffer, timeoutMs) => describeImage(buffer, { timeoutMs })

/** Marca un sticker como favorito (lo agrega si no estaba). */
export async function setFavorite(buffer, context = '') {
  const { id, desc } = await addSticker(buffer, context)
  book[id].favorite = true
  await save()
  return { id, desc }
}

// El bot decide si le gusta el sticker según su personalidad (seco, sarcástico, flojo).
async function likes(desc) {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    signal: withJob(60_000),
    body: JSON.stringify({
      model: CHAT_MODEL,
      stream: false,
      messages: [
        { role: 'system', content: 'Eres un bot de WhatsApp seco, sarcástico y flojo. Te gustan los stickers con caras de fastidio, burla, sarcasmo, flojera, indiferencia o humor absurdo. Responde solo SI o NO: ¿guardarías este sticker en tus favoritos para usarlo?' },
        { role: 'user', content: desc },
      ],
      options: { num_predict: 3, temperature: 0.4 },
    }),
  })
  if (!res.ok) return false
  return /^\s*s[ií]/i.test((await res.json())?.message?.content || '')
}

/**
 * Registra un sticker recibido. `context`: lo que se estaba hablando (para saber cuándo se usa).
 * Devuelve { id, desc, isNew }.
 */
export async function addSticker(buffer, context = '', { timeoutMs } = {}) {
  const b = await load()
  const id = stickerId(buffer)
  let entry = b[id]
  const isNew = !entry
  if (isNew) {
    const desc = await describe(buffer, timeoutMs)
    entry = b[id] = { desc, seen: 0, favorite: false, contexts: [], added: new Date().toISOString(), dv: DESC_VERSION }
    await fs.mkdir(DIR, { recursive: true })
    await fs.writeFile(path.join(DIR, `${id}.webp`), buffer)
    entry.favorite = await likes(desc).catch(() => false)
    console.log(`Sticker nuevo ${id}${entry.favorite ? ' ⭐' : ''}: ${desc}`)
  }
  entry.seen++
  const ctx = context.replace(/\s+/g, ' ').trim().slice(0, 120)
  if (ctx && !entry.contexts.includes(ctx)) {
    entry.contexts.push(ctx)
    while (entry.contexts.length > MAX_CONTEXTS) entry.contexts.shift()
  }
  // Los que la gente usa mucho también se vuelven favoritos.
  if (entry.seen >= 3 && !entry.banned) entry.favorite = true
  await prune()
  await save()
  return { id, desc: entry.desc, isNew }
}

// Si hay demasiados, borra los menos usados que no son favoritos.
async function prune() {
  const ids = Object.keys(book)
  if (ids.length <= MAX_STICKERS) return
  const victims = ids.filter((id) => !book[id].favorite).sort((a, b) => book[a].seen - book[b].seen).slice(0, ids.length - MAX_STICKERS)
  for (const id of victims) {
    delete book[id]
    await fs.rm(path.join(DIR, `${id}.webp`), { force: true })
    await fs.rm(path.join(DIR, `${id}.ogg`), { force: true })
  }
}

/** Favoritos para el prompt: [{ id, desc, contexts }], los más usados primero. */
export async function favorites(limit = 12) {
  const b = await load()
  return Object.entries(b)
    .filter(([, s]) => s.favorite && !s.banned)
    .sort(([, a], [, z]) => z.seen - a.seen)
    .slice(0, limit)
    // Orden y texto estables (por fecha y solo el primer contexto): así la lista no cambia en cada mensaje
    // y la IA no tiene que releerla.
    .sort(([, a], [, z]) => String(a.added).localeCompare(String(z.added)))
    .map(([id, s]) => ({ id, desc: s.desc, contexts: s.contexts.slice(0, 1) }))
}

export async function hasSticker(id) {
  const s = (await load())[id]
  return Boolean(s && !s.banned)
}

/** Prohíbe un sticker: nunca más lo usa (se lo pidieron). */
export async function banSticker(id) {
  const b = await load()
  if (!b[id]) return false
  b[id].banned = true
  b[id].favorite = false
  await save()
  return true
}

export const stickerIdOf = (buffer) => stickerId(buffer)

/** Descripción de un sticker ya conocido (sin usar la visión), o null si es nuevo. */
export async function knownDesc(buffer) {
  return (await load())[stickerId(buffer)]?.desc || null
}

// Stickers que sirven para "no entendí": caras de confusión, duda, "qué", "wtf".
const CONFUSED = /confus|dud|perplej|extra[ñn]|sorpren|rasc|interrog|\?|qu[eé]\b|what|wtf|huh|pensa|mirand|cejas|shock|serio/i

/** Sticker para cuando no entiende: uno de confusión si tiene, si no un favorito al azar. */
export async function confusedSticker() {
  const b = await load()
  const all = Object.keys(b).filter((id) => !b[id].banned)
  const confused = all.filter((id) => CONFUSED.test(b[id].desc))
  if (confused.length) return confused[Math.floor(Math.random() * confused.length)]
  return randomSticker()
}

/** Uno al azar: de los favoritos si hay, si no de toda la colección. */
export async function randomSticker() {
  const b = await load()
  const all = Object.keys(b).filter((id) => !b[id].banned)
  const favs = all.filter((id) => b[id].favorite)
  const pool = favs.length ? favs : all
  return pool.length ? pool[Math.floor(Math.random() * pool.length)] : null
}

export async function stickerFile(id) {
  const b = await load()
  if (!b[id]) return null
  b[id].seen++
  await save()
  return fs.readFile(path.join(DIR, `${id}.webp`)).catch(() => null)
}

export async function stats() {
  const b = await load()
  const all = Object.values(b)
  return { total: all.length, favorites: all.filter((s) => s.favorite).length }
}

/** Stickers prohibidos: [{ id, desc }] (para que sepa cuáles son si le preguntan). */
export async function bannedStickers() {
  const b = await load()
  return Object.entries(b).filter(([, s]) => s.banned).map(([id, s]) => ({ id, desc: s.desc }))
}

/** "Solo úsalo con X": el sticker queda prohibido para todos menos esas personas (ids o números). */
export async function allowOnlyFor(id, keys) {
  const b = await load()
  if (!b[id]) return false
  b[id].banned = true
  b[id].favorite = false
  b[id].onlyFor = [...new Set([...(b[id].onlyFor || []), ...keys])]
  await save()
  return true
}

/** Stickers prohibidos que sí puede usar con esta persona: [{ id, desc }]. */
export async function stickersOnlyFor(keys) {
  const b = await load()
  const set = new Set(keys.filter(Boolean))
  return Object.entries(b).filter(([, s]) => s.onlyFor?.some((k) => set.has(k))).map(([id, s]) => ({ id, desc: s.desc }))
}

// ---------------------------------------------------------------- sonido
// Stickers con sonido: el audio (Ogg/Opus) va al lado del WebP como <id>.ogg; `sound` = duración en ms.

export async function setStickerSound(id, audio, durationMs) {
  await fs.mkdir(DIR, { recursive: true })
  await fs.writeFile(path.join(DIR, `${id}.ogg`), audio)
  const b = await load()
  if (b[id]) {
    b[id].sound = durationMs
    await save()
  }
}

/** { audio, durationMs } si ese sticker tiene sonido guardado, o null. */
export async function stickerSound(id) {
  const audio = await fs.readFile(path.join(DIR, `${id}.ogg`)).catch(() => null)
  if (!audio) return null
  return { audio, durationMs: (await load())[id]?.sound || 3000 }
}

/** Descripción guardada de un sticker por id, o ''. */
/** Frases que se dijeron cuando se usaron los stickers (el modelo a veces las copia como respuesta). */
export async function stickerContexts() {
  const out = new Set()
  for (const e of Object.values(await load())) for (const c of e.contexts || []) for (const piece of c.split(' / ')) if (!piece.startsWith('[')) out.add(piece)
  return out
}

export async function descOf(id) {
  return (await load())[id]?.desc || ''
}

// ---------------------------------------------------------------- revisar descripciones
// Versión del prompt de visión. Al cambiarlo, los stickers con descripción vieja se describen otra vez,
// de a uno y en la fila de fondo (lo último en prioridad): favoritos y más usados primero.
const DESC_VERSION = 2

/** Ids con descripción vieja, en el orden en que conviene revisarlos. */
export async function staleDescriptions() {
  const b = await load()
  return Object.entries(b)
    .filter(([, s]) => (s.dv || 1) < DESC_VERSION && !s.banned)
    .sort(([, a], [, z]) => Number(z.favorite) - Number(a.favorite) || z.seen - a.seen)
    .map(([id]) => id)
}

/** Describe de nuevo un sticker (si sigue con descripción vieja). */
export async function redescribe(id) {
  const b = await load()
  if (!b[id] || (b[id].dv || 1) >= DESC_VERSION) return null
  const buffer = await fs.readFile(path.join(DIR, `${id}.webp`)).catch(() => null)
  if (!buffer) { b[id].dv = DESC_VERSION; await save(); return null }
  const desc = await describe(buffer, 240_000)
  const old = b[id].desc
  b[id].desc = desc
  b[id].dv = DESC_VERSION
  await save()
  console.log(`Descripción revisada ${id}: "${old.slice(0, 60)}" → "${desc.slice(0, 80)}"`)
  return desc
}

// ---------------------------------------------------------------- buscar por descripción
// "mándame el del gatito con no sé qué": busca en TODA la colección (no solo en los favoritos del prompt)
// comparando raíces de palabras ("gatito" ≈ "gato", "perros" ≈ "perro") con la descripción y los contextos.
const STOP = new Set('mandame manda mandar dame pasame envia enviame quiero sticker stickers uno una unos unas el la los las un de del al que con sin por para pero como era eso ese esa este esta esto algo asi bien recuerdo acuerdo creo tenia tiene tienes ahi aqui otro otra cual mas muy porfa favor oye mira solo tambien'.split(' '))
const stem = (w) => w.replace(/(cit[oa]s?|it[oa]s?|ill[oa]s?|es|s)$/, '').replace(/[oae]$/, '')
const stems = (t) => (t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-zñ]{3,}/g) || []).filter((w) => !STOP.has(w)).map(stem).filter((w) => w.length >= 3)

/** El sticker que mejor coincide con lo que piden: { id, score } (score = palabras que coinciden), o null. */
export async function findSticker(query) {
  const want = [...new Set(stems(query))]
  if (!want.length) return null
  const b = await load()
  let best = null
  for (const [id, s] of Object.entries(b)) {
    if (s.banned || s.onlyFor) continue
    const have = new Set(stems(`${s.desc} ${(s.contexts || []).join(' ')}`))
    const score = want.filter((w) => have.has(w)).length + (s.favorite ? 0.1 : 0)
    if (score >= 1 && (!best || score > best.score || (score === best.score && Math.random() < 0.5))) best = { id, score }
  }
  return best
}

/** Cuántas palabras del pedido coinciden con un sticker concreto. */
export async function matchScore(id, query) {
  const s = (await load())[id]
  if (!s) return 0
  const have = new Set(stems(`${s.desc} ${(s.contexts || []).join(' ')}`))
  return [...new Set(stems(query))].filter((w) => have.has(w)).length
}
