// Búsqueda en internet para lo que el modelo no sabe (partidos, noticias, precios, quién es alguien).
// Bing Noticias (RSS) para lo reciente y Wikipedia para lo general: gratis y sin clave.
// Si un sitio pide frenar (429/403) se le deja quieto un rato.

const UA = { 'user-agent': 'waST/1.0 (bot de chat)' }
const CACHE_MS = 10 * 60_000
const PAUSE_MS = 15 * 60_000
const cache = new Map() // consulta → { at, results }
const pausedUntil = new Map() // sitio → hora

const decode = (t) => t
  .replace(/<!\[CDATA\[|\]\]>/g, '')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

async function get(url) {
  const host = new URL(url).host
  if ((pausedUntil.get(host) || 0) > Date.now()) return null
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(12_000) })
  if (res.status === 429 || res.status === 403) pausedUntil.set(host, Date.now() + PAUSE_MS)
  return res.ok ? res.text() : null
}

/** Lee un RSS de noticias: [{ title, text, date }]. */
export function parseNews(xml) {
  return [...(xml || '').matchAll(/<item>(.*?)<\/item>/gs)].map(([, item]) => {
    const tag = (name) => decode(item.match(new RegExp(`<${name}>(.*?)</${name}>`, 's'))?.[1] || '')
    return { title: tag('title'), text: tag('description').includes(String.fromCharCode(0xfffd)) ? '' : tag('description'), date: new Date(tag('pubDate')) }
  }).filter((n) => n.title)
}

const words = (t) => [...new Set(t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9ñ]{3,}/g) || [])]

const FILLER = new Set('que cual cuales quien quienes como cuando cuanto cuanta donde por para con sin del los las una uno unos unas este esta ese esa eso esto fue son era hay sobre opinas opinion piensas crees sabes dime cuentame busca buscame busques investiga averigua puedes podrias favor tal dia ayer hoy anoche ahora manana semana fin pasado pasada oye bot kevin parece parecio viste sabias gano salio quedo jugo inventó invento esta estan'.split(' '))
const KEEP = { gano: 'ganador', salio: 'lanzamiento', quedo: 'resultado', jugo: 'partido resultado', invento: 'inventor' }

/** Consulta hecha con las palabras del mensaje (el modelo las cambia: "Real Barcelona"), o '' si no alcanza. */
export function queryFrom(question) {
  const list = words(question)
  const topic = list.filter((w) => !FILLER.has(w))
  if (!topic.length) return ''
  const extra = list.filter((w) => KEEP[w]).map((w) => KEEP[w])
  if (/\b(partido|juego)\b/i.test(question)) extra.push('resultado goles')
  // Lo que depende del país se busca en Colombia, si no nombran otro.
  if (/\b(d[oó]lar|gasolina|clima|salario|euro)\b/i.test(question) && !/\ben\s+\p{L}{4,}/iu.test(question)) extra.push('hoy Colombia')
  const orig = question.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []
  const plain = (w) => w.normalize('NFD').replace(/[̀-ͯ]/g, '')
  // Conserva los números cortos pegados al tema ("gta 6", "formula 1").
  return [...orig.filter((w) => topic.includes(plain(w)) || /^\d{1,4}$/.test(w)), ...extra].join(' ').slice(0, 100)
}

/** Días hacia atrás que valen según el mensaje ("ayer" no puede contestarse con un partido de hace un mes). */
export const daysBack = (question) => (/\b(hoy|ayer|anoche|antier|ahora)\b/i.test(question) ? 3 : /\b(semana|finde)\b/i.test(question) ? 7 : 120)

const dayOf = (d) => Date.parse(d.toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }))
/** "hoy", "ayer", "hace 3 días": el modelo no sabe restar fechas. */
export function ago(date, now = new Date()) {
  const n = Math.round((dayOf(now) - dayOf(date)) / 86_400_000)
  return n <= 0 ? 'hoy' : n === 1 ? 'ayer' : `hace ${n} días`
}

async function news(query, days) {
  const list = parseNews(await get(`https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=rss&setlang=es&cc=CO`))
  const want = words(query)
  const score = (n) => { const has = words(`${n.title} ${n.text}`); return want.filter((w) => has.includes(w)).length / (want.length || 1) }
  // Primero lo que de verdad habla del tema; entre lo parecido, lo más nuevo.
  return list.filter((n) => score(n) >= 0.34 && Date.now() - n.date < days * 86_400_000)
    .sort((a, b) => Math.round(score(b) * 3) - Math.round(score(a) * 3) || b.date - a.date).slice(0, 5)
    .map((n) => `- (${ago(n.date)}, ${n.date.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'America/Bogota' })}) ${n.title}. ${n.text.slice(0, 260)}`)
}

async function wiki(query) {
  const json = await get(`https://es.wikipedia.org/w/api.php?action=query&format=json&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrlimit=2&prop=extracts&exintro=1&explaintext=1&exlimit=2&exchars=900`)
  if (!json) return []
  return Object.values(JSON.parse(json).query?.pages || {}).sort((a, b) => a.index - b.index)
    .filter((p) => p.extract).map((p) => `- (Wikipedia) ${p.title}: ${p.extract.replace(/\s+/g, ' ')}`)
}

/** Texto con lo encontrado, o '' si no hay nada. recent: si la pregunta es de actualidad (solo noticias si las hay). */
export async function searchWeb(query, { recent = true, days = 120 } = {}) {
  const key = `${recent}|${days}|${query.toLowerCase()}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.results
  const safe = (p) => p.catch((err) => { console.error('Búsqueda falló:', err.message); return [] })
  let list = recent ? await safe(news(query, days)) : await safe(wiki(query))
  // Sin límite de fecha, Wikipedia completa lo que digan (o no) las noticias.
  if (recent && days > 7) list.push(...(await safe(wiki(query))))
  // Un cargo o un equipo cambian: un par de noticias recientes junto a Wikipedia.
  if (!recent) list.push(...(await safe(news(query, days))).slice(0, 2))
  const results = list.join('\n')
  if (results) cache.set(key, { at: Date.now(), results })
  while (cache.size > 50) cache.delete(cache.keys().next().value)
  return results
}

/** La consulta sin datos privados, o null si nombra a alguien conocido o trae un teléfono o correo. */
export function safeQuery(query, privateNames = []) {
  const q = query.replace(/["'«»`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100)
  if (q.length < 4 || /\d[\d\s-]{6,}\d|@/.test(q)) return null
  const has = new Set(words(q))
  // Solo nombres propios de gente del chat; "kevin" o "sebas" en la consulta = no se busca.
  if (privateNames.some((n) => words(n || '').some((w) => has.has(w)))) return null
  return q
}

/** Limpia lo que escribió el modelo: nada en otros alfabetos, ni "no encontré" mezclado con una respuesta. */
export function cleanParts(parts) {
  const ok = parts.filter((p) => !/[\p{Script=Han}\p{Script=Cyrillic}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}]/u.test(p))
  const miss = (p) => /no (lo )?encontr[eé]|no aparece|no (dice|sale) nada/i.test(p)
  const real = ok.filter((p) => !miss(p))
  // Solo quedó algo como "qué mal" o una negación sin dato: mejor decir que no se encontró.
  return ok.some(miss) && real.join(' ').length < 25 ? ok.filter(miss).slice(0, 1) : real
}

/** Quita las partes con cifras que no salen en lo encontrado (marcadores, precios o años inventados). */
export function groundedParts(parts, results) {
  const known = new Set((results.match(/\d+/g) || []).map(Number))
  return parts.filter((p) => (p.match(/\d+/g) || []).every((n) => known.has(Number(n))))
}
