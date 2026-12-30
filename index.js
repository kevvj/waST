import fs from 'fs/promises'
import { readFileSync } from 'fs'
import makeWASocket, {
  BufferJSON, Browsers, DisconnectReason, downloadMediaMessage, downloadContentFromMessage, jidDecode, fetchLatestBaileysVersion, fetchLatestWaWebVersion, normalizeMessageContent, useMultiFileAuthState,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import { parseCommand, HELP } from './src/commands.js'
import { imageToSticker, videoToSticker, animatedToSticker, imageToAnimatedSticker, extractAudio, extractMp3, MAX_MP3_SECONDS, MAX_SECONDS, MAX_ANIMATED } from './src/stickers.js'
import { addStickerMetadata, stickerSize } from './src/webp.js'
import { sendSoundSticker, installSoundDecoder, soundOf } from './src/sound-sticker.js'

installSoundDecoder() // así los stickers con sonido que llegan no pierden el audio
import { worthReacting } from './src/reactions.js'
import { downloadLink, findUrl, rememberLink, takeLink, linkRoles, LinkError, detectKind } from './src/links.js'
import { chatReply, setGroupDirectory, forgetWord, listWords, listAdvice, removeAdvice, pickReaction, noteMessage, recentContext, pickSticker } from './src/chat.js'
import { addSticker, stickerFile, describeImage, stats, knownDesc, banSticker, stickerIdOf, allowOnlyFor, setStickerSound, stickerSound, staleDescriptions, redescribe } from './src/stickerbook.js'
import { transcribe } from './src/voice.js'
import { summarize, sleepy, seenName, reflect, cleanAdvice, takeOwnSticker, keysForName, nameOf } from './src/chat.js'
import { getGroup, setGroup, loadSettings, isSilent } from './src/settings.js'
import { startAvisos } from './src/avisos.js'
import { countMessage } from './src/tumae.js'
import { enqueue, busy, queueSize, drain, current, preempted, touch, pressing } from './src/queue.js'
// Hacer stickers va primero; lo demás espera a que terminen.
const enqueueSticker = (label, fn) => enqueue(label, fn, { priority: 'high' })
// Contestarle a la gente va antes que las tareas de fondo.
const NORMAL = { priority: 'normal' }

const AUTH_DIR = process.env.AUTH_DIR || 'auth'
// Número del bot con código de país, solo dígitos (ej. 573001234567). Con él se vincula por código en vez de QR.
const PHONE = (process.env.PHONE_NUMBER || '').replace(/\D/g, '')
// Sin PACK_NAME el sticker va sin etiqueta (no muestra nombre de paquete ni autor).
const META = process.env.PACK_NAME ? { packName: process.env.PACK_NAME, publisher: process.env.PACK_AUTHOR || '' } : null
const tag = (webp) => (META ? addStickerMetadata(webp, META) : webp)
const MAX_INPUT = 16 * 1024 * 1024
const SESSION_MS = 5 * 60 * 1000

const logger = pino({ level: process.env.LOG_LEVEL || 'warn' })
let sock
let reconnectAttempt = 0
let connected = false

// Pasos pendientes por persona y chat: { step: 'media' | 'audio' | 'mp3', options, media, expires }
const sessions = new Map()
// Mensajes que mandó el bot, para no procesarlos como si fueran del usuario.
const sentIds = new Set()
const remember = (id) => { if (!id) return; sentIds.add(id); if (sentIds.size > 500) sentIds.delete(sentIds.values().next().value) }

// Avisos del tablero del equipo a su grupo (carpeta compartida AVISOS_DIR).
startAvisos({ dir: process.env.AVISOS_DIR, getSock: () => sock, isOpen: () => connected, remember, expect: process.env.AVISOS_GRUPO })

// El "tumae" de cada tanto cuenta todos los mensajes del chat: los de la gente (countIncoming) y los
// que manda el bot (countSent). Las reacciones no cuentan.
let sayTumae = null
function countIncoming({ key, message }) {
  const content = normalizeMessageContent(message)
  if (key.fromMe || !content || content.reactionMessage || content.encReactionMessage || content.protocolMessage) return
  sayTumae?.(key.remoteJid, { mentioned: isForMe(content) })
}

function countSent(s) {
  const { sendMessage, relayMessage } = s
  const count = (chat, info = { own: true }) => maybeTumae(chat, info, (text) => sendMessage(chat, { text })).catch((err) => console.error('No pude decir tumae:', err.message))
  sayTumae = count
  s.sendMessage = async (chat, content, ...rest) => {
    const sent = await sendMessage(chat, content, ...rest)
    if (!content?.react) count(chat)
    return sent
  }
  // Los stickers con sonido salen por aquí.
  s.relayMessage = async (chat, ...rest) => {
    const id = await relayMessage(chat, ...rest)
    count(chat)
    return id
  }
}

// De a uno: si llegan varios mensajes juntos, ninguno se pierde ni sale "tumae" dos veces.
let counting = Promise.resolve()
function countOne(chat, info) {
  const run = counting.then(async () => {
    const { tumae } = await getGroup(chat)
    if (!tumae || isSilent(chat)) return null
    const result = countMessage(tumae, info)
    await setGroup(chat, { tumae: result.state })
    return result
  })
  counting = run.catch(() => {})
  return run
}

async function maybeTumae(chat, info, send) {
  const { state, say } = (await countOne(chat, info)) || {}
  if (!say) return
  await wait(rand(4000, 15_000))
  try {
    remember((await send('tumae'))?.key?.id)
    console.log(`tumae en ${chat} (mensaje ${state.count} de ${state.every})`)
  } catch (err) {
    await setGroup(chat, { tumae: { ...(await getGroup(chat)).tumae, said: false } }) // sale en la próxima
    throw err
  }
}

// ---------------------------------------------------------------- conexión

async function start() {
  await loadSettings()
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  // La versión que publica WhatsApp Web: la que trae Baileys se queda vieja y WhatsApp la rechaza (error 405).
  const web = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(15_000) }).catch(() => null)
  const { version } = web?.isLatest ? web : await fetchLatestBaileysVersion().catch(() => ({}))
  let pairingRequested = false

  sock = makeWASocket({
    auth: state, logger, version,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false, syncFullHistory: false,
  })
  countSent(sock)
  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !state.creds.registered) {
      if (PHONE && !pairingRequested) {
        pairingRequested = true
        try {
          const code = await sock.requestPairingCode(PHONE)
          console.log(`\nCódigo de vinculación: ${code.match(/.{1,4}/g).join('-')}`)
          console.log('En WhatsApp: Dispositivos vinculados → Vincular dispositivo → Vincular con número de teléfono.\n')
        } catch (err) {
          console.error('No pude pedir el código de vinculación:', err.message)
        }
      } else if (!PHONE) {
        qrcode.generate(qr, { small: true })
        console.log('Escanea este QR con WhatsApp (Dispositivos vinculados).')
      }
    }

    if (connection === 'open') {
      reconnectAttempt = 0
      connected = true
      console.log('Bot listo y conectado a WhatsApp.')
      resumePending().catch((err) => console.error('No pude retomar lo pendiente:', err.message))
    }

    if (connection === 'close') {
      connected = false
      const status = lastDisconnect?.error?.output?.statusCode
      if (status === DisconnectReason.loggedOut) {
        console.log('WhatsApp cerró la sesión. Borro la sesión guardada; reinicia para vincular de nuevo.')
        // Se vacía la carpeta (no se borra: en Docker es un volumen montado y rmdir da EBUSY, el bot quedaba en bucle).
        for (const f of await fs.readdir(AUTH_DIR).catch(() => [])) await fs.rm(`${AUTH_DIR}/${f}`, { recursive: true, force: true })
        process.exit(1)
      }
      const delay = status === DisconnectReason.restartRequired ? 500 : Math.min(60_000, 1000 * 2 ** Math.min(reconnectAttempt++, 6))
      console.log(`Conexión cerrada (${status ?? 'sin código'}), reconectando en ${Math.round(delay / 1000)} s...`)
      setTimeout(() => start().catch((err) => console.error('Error al reconectar:', err)), delay)
    }
  })

  // Qué responde WhatsApp a lo que manda el bot en grupos (0 = rechazado).
  sock.ev.on('messages.update', (list) => {
    for (const { key, update } of list) if (key.fromMe && sentIds.has(key.id) && (update.status === 0 || update.messageStubParameters)) console.log(`Rechazado por WhatsApp: ${key.id} estado ${update.status} ${JSON.stringify(update.messageStubParameters || '')}`)
  })
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    console.log(`Llegaron ${messages.length} mensaje(s) (${type})`)
    for (const msg of messages) {
      // "append": mensajes que llegaron mientras el bot estaba apagado o reiniciando.
      // Se atienden si son recientes (no el historial viejo que WhatsApp sincroniza).
      if (type !== 'notify') {
        const sentAt = Number(msg.messageTimestamp || 0) * 1000
        if (type !== 'append' || msg.key.fromMe || sentAt < lastOnline) continue
      }
      if (!seenIds.has(msg.key.id)) countIncoming(msg)
      process1(msg)
    }
  })
}

// ---------------------------------------------------------------- mensajes

function textOf(content) {
  return content?.conversation || content?.extendedTextMessage?.text || content?.imageMessage?.caption || content?.videoMessage?.caption || content?.documentMessage?.caption || ''
}

// Imagen, GIF o video mandado como documento (ej. un .webp que en el navegador se mueve): image | video | null.
function documentKind(doc) {
  if (!doc) return null
  const mime = (doc.mimetype || '').toLowerCase()
  const name = (doc.fileName || '').toLowerCase()
  if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|3gp)$/.test(name)) return 'video'
  if (mime === 'image/gif' || name.endsWith('.gif')) return 'video'
  if (mime.startsWith('image/') || /\.(webp|png|jpe?g|heic)$/.test(name)) return 'image'
  return null
}

// Archivo de un contenido: { kind: 'image' | 'video' | 'gif' | 'audio', size }
function mediaOf(content) {
  if (!content) return null
  if (content.imageMessage) return { kind: 'image', size: Number(content.imageMessage.fileLength || 0) }
  if (content.videoMessage) return { kind: content.videoMessage.gifPlayback ? 'gif' : 'video', size: Number(content.videoMessage.fileLength || 0) }
  if (content.audioMessage) return { kind: 'audio', size: Number(content.audioMessage.fileLength || 0) }
  // Imagen o video como documento: load() ve si el WebP es animado.
  const docKind = documentKind(content.documentMessage)
  if (docKind) return { kind: docKind, size: Number(content.documentMessage.fileLength || 0) }
  if (content.stickerMessage && !content.stickerMessage.isAnimated) return { kind: 'image', size: Number(content.stickerMessage.fileLength || 0) }
  // Sticker animado (con o sin sonido): va como video; videoToSticker lee WebP animado. Así !audio le cambia el sonido.
  if (content.stickerMessage) return { kind: 'video', size: Number(content.stickerMessage.fileLength || 0) }
  return null
}

// El archivo del propio mensaje, el del mensaje al que responde o, si no hay, un link del texto.
function findMedia(msg, content, url, { quoted: useQuoted = true } = {}) {
  const own = mediaOf(content)
  if (own) return { ...own, source: msg }
  const ctx = content?.extendedTextMessage?.contextInfo
  const quoted = useQuoted ? normalizeMessageContent(ctx?.quotedMessage) : null
  const fromQuote = mediaOf(quoted)
  if (!fromQuote) return url ? { kind: 'link', url } : null
  return {
    ...fromQuote,
    source: { key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false }, message: quoted },
  }
}

// Descarga el archivo de un mensaje. Algunos stickers (de paquetes o reenviados) traen un host que no existe
// (ej. a.whatsapp.net): si falla por DNS, se reintenta con el host normal de WhatsApp.
async function downloadMedia(source) {
  const ctx = { logger, reuploadRequest: sock.updateMediaMessage }
  try {
    return await downloadMediaMessage(source, 'buffer', {}, ctx)
  } catch (err) {
    if (err?.cause?.code !== 'ENOTFOUND') throw err
    return downloadMediaMessage(source, 'buffer', { host: 'mmg.whatsapp.net' }, ctx)
  }
}

// Devuelve { buffer, kind }. En los links el tipo se sabe después de bajar el archivo.
async function load(media) {
  if (media.kind === 'link') return downloadLink(media.url)
  if (media.size > MAX_INPUT) throw new UserError('Ese archivo pasa de 16 MB.')
  const buffer = await downloadMedia(media.source)
  // Muchos stickers animados (de paquetes) no traen isAnimated: se mira el archivo para no dejarlos quietos.
  if (media.kind === 'image' && buffer.toString('ascii', 8, 12) === 'WEBP') return { buffer, kind: (await detectKind(buffer)) === 'image' ? 'image' : 'video' }
  return { buffer, kind: media.kind }
}

// Sonido de un sticker: el que venía en el mensaje o, si ya no está, el guardado en la colección. null si no tiene.
async function stickerAudio(media) {
  const snd = soundOf(normalizeMessageContent(media.source.message).stickerMessage)
  if (snd) {
    try { return await downloadSound(snd) } catch (err) { console.error('No pude bajar el sonido del sticker:', err.message) }
  }
  return (await stickerSound(stickerIdOf(await downloadMedia(media.source))))?.audio || null
}

async function downloadSound(snd) {
  const chunks = []
  for await (const c of await downloadContentFromMessage(snd, 'audio')) chunks.push(c)
  return Buffer.concat(chunks)
}

class UserError extends Error {}

async function reply(msg, text) {
  const sent = await sock.sendMessage(msg.key.remoteJid, { text, linkPreview: null }, { quoted: msg })
  remember(sent?.key?.id)
}

async function sendPlain(msg, webp) {
  const sent = await sock.sendMessage(msg.key.remoteJid, { sticker: tag(webp), isAnimated: webp.includes("ANIM"), ...stickerSize(webp) }, { quoted: msg })
  remember(sent?.key?.id)
  collect(msg, webp)
}

// Los stickers que hace el bot también van a su colección (después, sin estorbar la fila).
function collect(msg, webp) {
  if (queueSize() > 3) return
  enqueue('guardar sticker', () => addSticker(webp, recentContext(msg.key.remoteJid))).catch(() => {})
}

// Sticker de su colección: con sonido si lo tiene guardado (si falla, va sin sonido).
async function sendCollected(chat, id, file, options = {}) {
  let sound = await stickerSound(id).catch(() => null)
  if (sound) {
    try {
      // Algunos llegan en AAC: hay que pasarlos a Ogg/Opus o no suenan.
      if (sound.audio.toString('ascii', 0, 4) !== 'OggS') sound = await extractAudio(sound.audio)
      if (!sound) throw new Error('audio vacío')
      return { key: { id: await sendSoundSticker(sock, chat, { sticker: file, audio: sound.audio, durationMs: sound.durationMs, quoted: options.quoted, ...stickerSize(file) }) } }
    } catch (err) {
      console.error('Sticker con sonido falló, va sin sonido:', err.message)
    }
  }
  return sock.sendMessage(chat, { sticker: file, ...stickerSize(file) }, options)
}

// El video no cabía: se recortó (el sonido queda completo). Aviso corto.
async function warnShortened(msg, webp) {
  if (!webp?.shortenedTo) return
  await reply(msg, `Lo recorté a ${String(Math.round(webp.shortenedTo * 10) / 10).replace('.', ',')} s.`)
}

// Sticker con sonido; si WhatsApp lo rechaza, lo manda sin sonido.
async function sendWithSound(msg, webp, sound) {
  const sticker = tag(webp)
  collect(msg, webp)
  try {
    remember(await sendSoundSticker(sock, msg.key.remoteJid, { sticker, audio: sound.audio, durationMs: sound.durationMs, quoted: msg, ...stickerSize(sticker) }))
  } catch (err) {
    console.error('Falló el sticker con sonido, lo mando sin sonido:', err.message)
    await sendPlain(msg, webp)
    await reply(msg, 'No pude ponerle el sonido, así que va sin sonido.')
  }
}

// Junta la imagen o video (getImage → { kind, buffer }) con el sonido de otro archivo o link.
async function makeAudioSticker(msg, options, getImage, soundMedia) {
  await react(msg, '⏳')
  return enqueueSticker('sticker con audio', async () => {
    const { buffer: buf, kind } = await getImage()
    const from = soundMedia.sound ? { buffer: soundMedia.sound } : await load(soundMedia)
    // TikTok de fotos: el sonido viene aparte.
    const sound = from.kind === 'image' && !from.audio ? null : await extractAudio(from.audio ?? from.buffer)
    if (!sound) { await react(msg, ''); return reply(msg, 'Ese archivo no tiene sonido. Prueba con otro audio.') }
    const seconds = sound.durationMs / 1000
    if (options.removeBg && kind !== 'image') await reply(msg, 'Quitar el fondo solo funciona con imágenes; hago el sticker normal.')
    // Sticker animado sin texto: se reusa tal cual (solo cambia el sonido), sin perder calidad ni fps.
    // Con !full o !zoom se ajusta con sharp (si no hay nada que ajustar, también queda tal cual).
    let reuse = kind !== 'image' && !options.text && buf.toString('ascii', 8, 12) === 'WEBP' && buf.length <= MAX_ANIMATED ? buf : null
    if (reuse && (options.whole || options.enlarge)) reuse = await animatedToSticker(buf, options)
    const webp = reuse ? reuse
      : kind === 'image'
        ? await imageToAnimatedSticker(buf, { ...options, seconds })
        : await videoToSticker(buf, { ...options, seconds })
    await sendWithSound(msg, webp, sound)
    await warnShortened(msg, webp)
    return react(msg, '')
  })
}

// !mp3: el sonido de un link como archivo MP3 (documento, para que se descargue con su nombre).
async function sendMp3(msg, url) {
  await react(msg, '⏳')
  await enqueueSticker('mp3', async () => {
    const { buffer, kind, audio } = await downloadLink(url)
    // TikTok de fotos: el sonido viene aparte.
    const source = kind === 'image' ? audio : buffer
    const sound = source ? await extractMp3(source) : null
    if (!sound) throw new UserError('Ese link no tiene sonido.')
    if (sound.tooLong) throw new UserError(`Eso dura más de ${MAX_MP3_SECONDS} segundos, mándame algo más corto.`)
    const sent = await sock.sendMessage(msg.key.remoteJid, { document: sound.audio, mimetype: 'audio/mpeg', fileName: 'audio.mp3' }, { quoted: msg })
    remember(sent?.key?.id)
  })
  await react(msg, '')
}

async function handleMessage(msg) {
  const content = normalizeMessageContent(msg.message)
  if (!content || !msg.key.remoteJid || msg.key.remoteJid === 'status@broadcast') return
  if (sentIds.has(msg.key.id)) return
  // Hay actividad: las tareas de fondo esperan a que el chat se calme.
  if (!msg.key.fromMe) touch()

  const chat = msg.key.remoteJid
  // Recuerda a cada quien por su número, con el nombre que tiene en WhatsApp.
  if (!msg.key.fromMe && msg.pushName) seenName(userOf(msg.key.participant || chat), msg.pushName).catch(() => {})
  const key = `${chat}|${msg.key.participant || (msg.key.fromMe ? 'yo' : chat)}`
  let session = sessions.get(key)
  if (session && session.expires < Date.now()) { sessions.delete(key); session = null }

  // "@bot !s": se ignoran las etiquetas que van antes del comando.
  const command = parseCommand(textOf(content).replace(/^(\s*@\S+)+\s*/, ''))
  // En el propio número solo cuentan los comandos con "!" o un paso pendiente.
  if (msg.key.fromMe && !command?.explicit && !session) return

  if (command?.action === 'help') return reply(msg, HELP)
  // "!algo" que no es un comando (en privado): se avisa al instante, sin pasar por la IA.
  if (!command && !session && !chat.endsWith('@g.us') && /^\s*![a-záéíóúñ]{2,}\b/i.test(textOf(content))) return reply(msg, 'ese comando no existe, mira *!ayuda*')
  if (command?.action === 'forget') {
    return reply(msg, (await forgetWord(command.word)) ? 'listo, olvidado' : 'esa ni la conocía')
  }
  if (command?.action === 'reactions') {
    if (!chat.endsWith('@g.us')) return reply(msg, 'eso es solo para grupos')
    if (command.value === null) return reply(msg, `reacciones: *${(await getGroup(chat)).reactions ? 'on' : 'off'}*`)
    await setGroup(chat, { reactions: command.value })
    return reply(msg, command.value ? 'va, reacciono cuando me dé la gana' : 'ok, ya no reacciono')
  }
  if (command?.action === 'stickers') {
    if (!chat.endsWith('@g.us')) return reply(msg, 'eso es solo para grupos')
    if (command.value === null) return reply(msg, `stickers por mi cuenta: *${(await getGroup(chat)).stickers === false ? 'off' : 'on'}*`)
    await setGroup(chat, { stickers: command.value })
    return reply(msg, command.value ? 'va' : 'ok, me los guardo')
  }
  if (command?.action === 'silence') {
    if (command.value === null) return reply(msg, `silencio: *${isSilent(chat) ? 'on' : 'off'}*`)
    await setGroup(chat, { silent: command.value })
    return reply(msg, command.value ? 'ok, me callo' : 'volví')
  }
  if (command?.action === 'advice') {
    const tips = await listAdvice()
    return reply(msg, tips.length ? '*Consejos que sigo:*\n' + tips.map((t, i) => `${i + 1}. ${t}`).join('\n') : 'nadie me ha dicho nada todavía')
  }
  if (command?.action === 'delAdvice') {
    const gone = await removeAdvice(command.n)
    return reply(msg, gone ? `listo, ya no: "${gone}"` : 'ese número no existe, mira *!consejos*')
  }
  if (command?.action === 'words') {
    const words = await listWords()
    return reply(msg, words.length ? '*Lo que sé:*\n' + words.map(([k, v]) => `• *${k}*: ${v}`).join('\n') : 'todavía no me han enseñado nada')
  }
  if (command?.action === 'status') {
    const s = await stats()
    const up = Math.floor(process.uptime() / 60)
    return reply(msg, [
      `fila: ${queueSize()}${current() ? ` (ahora: ${current()})` : ''}`,
      `stickers: ${s.total} (${s.favorites} favoritos)`,
      `prendido hace ${up < 60 ? `${up} min` : `${Math.floor(up / 60)} h`}`,
      sleepy() ? 'y con sueño' : '',
    ].filter(Boolean).join('\n'))
  }
  if (command?.action === 'summary') {
    if (!chat.endsWith('@g.us')) return reply(msg, 'eso es solo para grupos')
    await react(msg, '⏳')
    const text = await enqueue('resumen', () => summarize(chat), NORMAL).catch(() => null)
    await react(msg, '')
    return reply(msg, text || 'no han dicho nada que valga la pena')
  }
  if (command?.action === 'scold') {
    await react(msg, '⏳')
    const text = await enqueue('regaño', () => reflect(chat, command.note), NORMAL).catch(() => null)
    await react(msg, '')
    return reply(msg, text || 'no veo nada que revisar todavía')
  }
  if (command?.action === 'cancel') {
    sessions.delete(key)
    return reply(msg, session ? 'Listo, cancelado.' : 'No había nada pendiente.')
  }

  const text = textOf(content)
  // Registro corto de cada mensaje: qué es y si es para el bot (para revisar cuando no contesta).
  if (!msg.key.fromMe) {
    const kind = Object.keys(content).find((k) => k.endsWith("Message") && k !== "messageContextInfo") || "conversation"
    const re = contextOf(content)?.participant
    console.log(`→ ${chat.endsWith("@g.us") ? "grupo" : "privado"} ${kind.replace("Message", "")}${re ? ` (resp. a ${userOf(re)}${re.endsWith("@lid") ? " lid" : ""})` : ""}${shouldChat(chat, content) ? " (para mí)" : ""}${command ? ` comando ${command.action}` : ""}: ${text.slice(0, 50)}`)
  }
  // Un link suelto solo cuenta si va con un comando o si el bot está esperando un archivo.
  // El archivo del mensaje citado solo cuenta con un comando o un paso en curso: responderle a un
  // sticker o foto del bot con texto es conversación, no un pedido de convertirlo.
  // Con un comando también sirve el link del mensaje al que responde o el que mandó justo antes.
  const takesLink = ['sticker', 'mp3'].includes(command?.action)
  const recentUrl = takesLink ? takeLink(key) : null
  const quotedUrl = takesLink ? findUrl(textOf(normalizeMessageContent(contextOf(content)?.quotedMessage))) : null
  if (!command && !session) rememberLink(key, text)
  // El link junto al comando manda sobre el archivo citado; en !audio con archivo, el link es el sonido.
  const hasFile = ['image', 'video', 'gif'].includes(findMedia(msg, content, null)?.kind)
  const { soundUrl, skipQuote } = linkRoles(command, hasFile, recentUrl)
  const media = findMedia(msg, content, command?.url || (session && !command ? findUrl(text) : null) || quotedUrl || recentUrl, { quoted: Boolean(command || session) && !skipQuote })
  // Notas de voz (fuera del paso de !audio): las transcribe y las contesta como texto.
  if (!command && !session && content.audioMessage && !msg.key.fromMe) return handleVoice(msg, content).catch((err) => console.error('Error con una nota de voz:', err.message))
  // Fotos sin comando, en privado o etiquetándolo: las mira y las comenta.
  if (!command && !session && content.imageMessage && !msg.key.fromMe && shouldChat(chat, content)) return handlePhoto(msg, content).catch((err) => console.error('Error con una foto:', err.message))
  // Fotos del grupo sin etiquetarlo: si las reacciones están prendidas, mira algunas y reacciona si lo amerita.
  if (!command && !session && content.imageMessage && !msg.key.fromMe && chat.endsWith('@g.us')) return reactToPhoto(msg, content).catch(() => {})
  // Stickers que le mandan (no los que son para convertir): los ve, los guarda y a veces responde.
  if (!command && !session && content.stickerMessage && !msg.key.fromMe) return handleSticker(msg, content).catch((err) => console.error('Error con un sticker:', err.message))
  // Lo etiquetan sobre una nota de voz: la oye y contesta.
  if (!command && !media?.kind?.match(/image|video|gif/) && !msg.key.fromMe && content.extendedTextMessage && shouldChat(chat, content)) {
    const audio = taggedAudio(msg, content, text.replace(/@\S+/g, '').trim())
    if (audio) return answerAudio(msg, audio).catch((err) => console.error('Error con una nota de voz:', err.message))
  }
  // Cierres ("ok", "gracias", "jaja") cuando lo etiquetan o le responden: solo reacciona.
  if (!command && !media && text && !msg.key.fromMe && shouldChat(chat, content) && closureReaction(text)) return reactOnly(msg, closureReaction(text))
  // Reacciones en grupos (si están prendidas): no bloquea nada, corre aparte.
  if (!command && text && !msg.key.fromMe && chat.endsWith('@g.us')) maybeReact(msg, text, shouldChat(chat, content)).catch(() => {})
  // En grupos, lo que se habla sin etiquetarlo queda como contexto (no contesta).
  if (!command && !media && text && !msg.key.fromMe && chat.endsWith('@g.us') && !shouldChat(chat, content)) {
    noteMessage(chat, userOf(msg.key.participant), text.replace(/@\d+/g, '').trim())
    maybeSpontaneousSticker(chat).catch(() => {})
    return
  }
  // Texto normal: el bot conversa (en privado siempre; en grupos si lo etiquetan o le responden).
  if (!command && !media && text && !msg.key.fromMe && shouldChat(chat, content)) {
    const banned = await maybeBanSticker(msg, content, text).catch(() => null)
    const note = !banned ? '' : banned.includes(', solo') ? `ese sticker ${banned.split(', ').slice(1).join(', ')}` : 'ese sticker queda prohibido, nunca más lo usas'
    const quote = quoteOf(content)
    return queueChat(msg, (quote ? `${quote} ` : '') + (banned ? `${text} [ya lo anotaste: ${note}. Confírmalo y haz lo demás que te pidan]` : text))
  }
  // Reacciones, textos normales, etc.: no son para el bot.
  if (!command && !media) return
  const save = (data) => sessions.set(key, { ...data, expires: Date.now() + SESSION_MS })

  try {
    // !mp3: solo links; si no hay, se pide.
    if (command?.action === 'mp3' || (session?.step === 'mp3' && !command)) {
      const url = command ? command.url || quotedUrl || recentUrl : findUrl(text)
      if (!url) {
        save({ step: 'mp3' })
        return await reply(msg, 'Envíame el *link* del video y te mando el sonido. Escribe *!cancelar* para salir.')
      }
      sessions.delete(key)
      return await sendMp3(msg, url)
    }

    // Paso 2 de !audio: ya tenemos la imagen y llega el audio.
    if (session?.step === 'audio' && !command) {
      // Un sticker con sonido (mandado o respondiéndole): se usa su audio.
      if (media?.source && normalizeMessageContent(media.source.message)?.stickerMessage) {
        const sound = await stickerAudio(media)
        if (!sound) return reply(msg, 'Ese sticker no tiene sonido. Mándame otro, o un *audio* 🎤. Escribe *!cancelar* para salir.')
        sessions.delete(key)
        return await makeAudioSticker(msg, session.options, () => session.media, { sound })
      }
      if (!['audio', 'video', 'link'].includes(media?.kind)) {
        return reply(msg, 'Ahora envíame el *audio* o una *nota de voz* 🎤 (o un video o sticker con sonido, para usar el suyo). Escribe *!cancelar* para salir.')
      }
      sessions.delete(key)
      return await makeAudioSticker(msg, session.options, () => session.media, media)
    }

    let options = command
    // Paso 2 de un comando suelto: llega la imagen que pedimos.
    if (!options && session?.step === 'media' && media && media.kind !== 'audio') {
      options = session.options
      sessions.delete(key)
    }
    // Solo se responde a comandos (o al paso que pidió un comando).
    if (!options) return

    if (!media || media.kind === 'audio') {
      save({ step: 'media', options })
      return reply(msg, options.withAudio
        ? '🔊 Sticker con audio. Paso 1: envíame la *imagen, GIF o video*.'
        : 'Envíame la *imagen, GIF o video* para hacer el sticker.')
    }

    // "!audio <link>" con un archivo (propio o citado): ya está todo, no se pregunta nada.
    if (options.withAudio && soundUrl) {
      sessions.delete(key)
      return await makeAudioSticker(msg, options, () => load(media), { kind: 'link', url: soundUrl })
    }

    if (options.withAudio) {
      if (media.kind === 'link') await react(msg, '⏳')
      const { buffer, kind } = await load(media)
      if (media.kind === 'link') await react(msg, '')
      save({ step: 'audio', options, media: { kind: kind === 'image' ? 'image' : 'video', buffer } })
      return reply(msg, `Paso 2: ahora envíame el *audio* o una *nota de voz* 🎤 (máx. ${MAX_SECONDS} s; si es más largo uso el inicio).\nTambién sirve un *sticker con sonido*: mándalo o respóndele con cualquier texto.`)
    }

    // ⏳ desde ya (se nota que está en fila); el trabajo empieza cuando le toque.
    await react(msg, '⏳')
    await enqueueSticker('sticker', async () => {
      const { buffer, kind, audio } = await load(media)
      const source = options.mute ? null : kind === 'video' ? buffer : audio
      const sound = source ? await extractAudio(source).catch((err) => { console.error('No pude sacar el sonido:', err.message); return null }) : null
      const seconds = sound ? sound.durationMs / 1000 : undefined
      if (kind === 'image') {
        if (options.removeBg) await reply(msg, 'Quitando el fondo con IA...')
        if (sound) await sendWithSound(msg, await imageToAnimatedSticker(buffer, { ...options, seconds }), sound)
        else await sendPlain(msg, await imageToSticker(buffer, options))
      } else {
        if (options.removeBg) await reply(msg, 'Quitar el fondo solo funciona con imágenes; hago el sticker normal.')
        const webp = await videoToSticker(buffer, { ...options, seconds })
        if (sound) await sendWithSound(msg, webp, sound)
        else await sendPlain(msg, webp)
        await warnShortened(msg, webp)
      }
    })
    await react(msg, '')
  } catch (err) {
    console.error('Error al crear el sticker:', err)
    await react(msg, '')
    await reply(msg, err instanceof UserError || err instanceof LinkError ? err.message
      : command?.action === 'mp3' || session?.step === 'mp3' ? 'No pude sacar el sonido de ese link. Prueba con otro.'
      : 'Hubo un problema al crear el sticker. Prueba con otro archivo.')
  }
}

// ---------------------------------------------------------------- reacciones

const lastReaction = new Map() // grupo → hora
const sinceReaction = new Map() // grupo → mensajes desde la última reacción
const REACT_GAP = 5 * 60_000
const REACT_EVERY = 8

async function maybeReact(msg, text, tagged, ignoreQueue = false) {
  const chat = msg.key.remoteJid
  if (!(await getGroup(chat)).reactions) return
  // El modelo dice que sí a casi todo, así que el límite lo pone el código: lo común ni se evalúa, y entre
  // una reacción y otra deben pasar 5 min y 8 mensajes.
  sinceReaction.set(chat, (sinceReaction.get(chat) ?? REACT_EVERY) + 1)
  const canReact = () => sinceReaction.get(chat) > REACT_EVERY && Date.now() - (lastReaction.get(chat) || 0) > REACT_GAP
  if (!canReact() || !worthReacting(text)) return
  if (queueSize() > 6 && !ignoreQueue) return
  try {
    // De últimas en la fila: cualquier sticker o respuesta la corta.
    const emoji = await enqueue('reacción', () => pickReaction(text))
    if (!emoji || !canReact()) return
    lastReaction.set(chat, Date.now())
    sinceReaction.set(chat, 0)
    await wait(rand(1500, 6000))
    const sent = await sock.sendMessage(chat, { react: { text: emoji, key: msg.key } })
    remember(sent?.key?.id)
    console.log(`Reaccioné ${emoji} en ${chat}`)
  } catch { /* cortada por algo más importante: se pierde, no pasa nada */ }
}

// ---------------------------------------------------------------- sticker espontáneo

const ACTIVE_WINDOW = 3 * 60_000 // "grupo activo": muchos mensajes en 3 min
const ACTIVE_MIN = 8
const SPONTANEOUS_COOLDOWN = 15 * 60_000 // como mucho uno cada 15 min por grupo
const activity = new Map() // grupo → [horas de mensajes]
const lastSpontaneous = new Map()

async function maybeSpontaneousSticker(chat) {
  const now = Date.now()
  const times = (activity.get(chat) || []).filter((t) => now - t < ACTIVE_WINDOW)
  times.push(now)
  activity.set(chat, times)
  if (times.length < ACTIVE_MIN) return
  if (now - (lastSpontaneous.get(chat) || 0) < SPONTANEOUS_COOLDOWN) return
  if ((await getGroup(chat)).stickers === false) return
  if (pressing() || Math.random() > 0.3) return
  lastSpontaneous.set(chat, now) // cuenta el intento aunque decida no mandar nada
  await enqueue('sticker espontáneo', async () => {
    if (!takeOwnSticker(chat)) return // mandó uno hace poco
    const id = await pickSticker(chat)
    if (!id) return
    const file = await stickerFile(id)
    if (!file) return
    await wait(rand(1000, 4000))
    const sent = await sendCollected(chat, id, file)
    remember(sent?.key?.id)
    console.log(`Sticker espontáneo ${id} en ${chat}`)
  })
}

// ---------------------------------------------------------------- cierres y stickers

// "ok", "gracias", "jaja"…: no hay nada que contestar, solo una reacción.
function closureReaction(text) {
  const t = text.replace(/@\S+/g, '').trim().toLowerCase()
  if (!t || t.length > 25 || t.includes('?')) return null
  if (/^(j[aeji]+j?[aj]*|x+d+|😂|🤣|💀)+[!. ]*$/u.test(t)) return '😂'
  if (/^(gracias|grax|gracia|ty|thx|muchas gracias|graciass*)[!. ]*$/.test(t)) return '❤️'
  if (/^(ok+|okay|oki|okis|va|vale|dale|listo|bueno|ya|s[ií]|perfecto|bien|de una|entendido|ah ok|ahh*|aja|ajá|👍|👌)[!. ]*$/u.test(t)) return '👍'
  return null
}

async function reactOnly(msg, emoji) {
  await wait(rand(1500, 5000))
  await sock.readMessages([msg.key]).catch(() => {})
  const sent = await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }).catch(() => null)
  remember(sent?.key?.id)
  console.log(`Solo reaccioné ${emoji} a un cierre en ${msg.key.remoteJid}${sent ? '' : ' (falló)'}`)
}

const MAX_VOICE = 300 // segundos
const lastAudio = new Map() // "chat|persona" → { msg, t }: su última nota de voz

// Lo etiquetan respondiendo a una nota de voz, o con "@bot" solo justo después de mandarla.
function taggedAudio(msg, content, text) {
  const ctx = contextOf(content)
  const quoted = normalizeMessageContent(ctx?.quotedMessage)
  if (quoted?.audioMessage) {
    return { source: { key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant, fromMe: false }, message: quoted }, extra: text }
  }
  if (text) return null
  const last = lastAudio.get(`${msg.key.remoteJid}|${msg.key.participant || msg.key.remoteJid}`)
  if (last && Date.now() - last.t < 3 * 60_000) return { source: last.msg, extra: '' }
  return null
}

async function answerAudio(msg, { source, extra }) {
  const secs = Number(normalizeMessageContent(source.message)?.audioMessage?.seconds || 0)
  if (secs > MAX_VOICE) return reply(msg, 'no voy a oír 5 minutos de audio')
  await sock.readMessages([msg.key]).catch(() => {})
  const buffer = await downloadMedia(source)
  const said = await enqueue('nota de voz', () => transcribe(buffer), NORMAL)
  console.log(`Nota de voz etiquetada (${secs} s): ${said.slice(0, 80) || '(nada)'}`)
  if (!said) return reactOnly(msg, '🤨')
  const close = !extra && closureReaction(said)
  if (close) return reactOnly(msg, close)
  queueChat(msg, `[nota de voz] ${said}${extra ? ` ${extra}` : ''}`)
}

async function handleVoice(msg, content) {
  const chat = msg.key.remoteJid
  let forMe = shouldChat(chat, content)
  const secs = Number(content.audioMessage.seconds || 0)
  lastAudio.set(`${chat}|${msg.key.participant || chat}`, { msg, t: Date.now() })
  // Las de grupo sin etiquetarlo se oyen si son cortas y no hay fila: si dicen "bot", son para él.
  if (!forMe && (!chat.endsWith('@g.us') || busy() || secs > 60)) return
  if (secs > MAX_VOICE) return forMe ? reply(msg, 'no voy a oír 5 minutos de audio') : null
  const buffer = await downloadMedia(msg)
  const said = await enqueue('nota de voz', () => transcribe(buffer), NORMAL)
  console.log(`Nota de voz (${secs} s): ${said.slice(0, 80) || '(nada)'}`)
  if (!forMe && /\b(bot|bott?ito|robot)\b/i.test(said)) forMe = true
  if (!forMe && !(await getGroup(chat)).reactions) {
    if (said) noteMessage(chat, userOf(msg.key.participant), `[nota de voz] ${said}`)
    return
  }
  if (!said) return forMe ? reactOnly(msg, '🤨') : null
  if (forMe) {
    const close = closureReaction(said)
    return close ? reactOnly(msg, close) : queueChat(msg, `[nota de voz] ${said}`)
  }
  noteMessage(chat, userOf(msg.key.participant), `[nota de voz] ${said}`)
  maybeReact(msg, said, false).catch(() => {})
}

async function handlePhoto(msg, content) {
  const buffer = await downloadMedia(msg)
  const desc = await enqueue('ver foto', () => describeImage(buffer, { photo: true }), NORMAL)
  const caption = textOf(content).replace(/@\d+/g, '').trim()
  console.log(`Foto: ${desc.slice(0, 80)}`)
  queueChat(msg, `[foto: ${desc}]${caption ? ` ${caption}` : ''}`)
}

async function reactToPhoto(msg, content) {
  const chat = msg.key.remoteJid
  if (!(await getGroup(chat)).reactions || busy() || Math.random() > 0.6) return
  const buffer = await downloadMedia(msg)
  const desc = await enqueue('ver foto', () => describeImage(buffer, { photo: true }))
  const caption = textOf(content).trim()
  const text = `[foto: ${desc}]${caption ? ` ${caption}` : ''}`
  noteMessage(chat, userOf(msg.key.participant), text)
  maybeReact(msg, text, true, true).catch(() => {})
}

// Los stickers se miran en la fila común. Los de grupo sin etiquetar se saltan si la fila está llena.
// Último sticker visto en cada chat (de la gente o del bot): para "no uses ese sticker".
const lastStickerIn = new Map()
async function handleSticker(msg, content) {
  const chat = msg.key.remoteJid
  const forMe = shouldChat(chat, content)
  if (!forMe && queueSize() > 3) return
  const buffer = await downloadMedia(msg)
  lastStickerIn.set(chat, stickerIdOf(buffer))
  // Si trae sonido, el audio se guarda al final de la fila (lo último en prioridad).
  const snd = soundOf(content.stickerMessage)
  if (snd) {
    enqueue('guardar sonido', async () => {
      await setStickerSound(stickerIdOf(buffer), await downloadSound(snd), Math.max(1, Number(snd.seconds) || 3) * 1000)
      console.log(`Sonido guardado para el sticker ${stickerIdOf(buffer)}`)
    }).catch((err) => console.error('No pude guardar el sonido del sticker:', err.message))
  }
  if (forMe) {
    // Es para él: prioridad de respuesta. Si ya lo conoce es instantáneo; si es nuevo y la visión
    // tarda más de 45 s, contesta igual sin descripción (el sticker se describe después).
    const desc = await enqueue('ver sticker', () => addSticker(buffer, recentContext(chat), { timeoutMs: 45_000 }), NORMAL)
      .then((r) => r.desc)
      .catch(() => { collect(msg, buffer); return null })
    return queueChat(msg, desc ? `[sticker: ${desc}]` : '[sticker]')
  }
  // No es para él: reacciona de una con lo que sepa del sticker (si ya lo conoce, sabe qué es);
  // describirlo con la visión queda de fondo para cuando el chat esté quieto.
  const known = await knownDesc(buffer).catch(() => null)
  if (!known) enqueue('ver sticker', () => addSticker(buffer, recentContext(chat))).catch(() => {})
  else addSticker(buffer, recentContext(chat)).catch(() => {}) // ya conocido: solo suma el uso, sin visión
  const text = known ? `[sticker: ${known}]` : '[sticker]'
  if (chat.endsWith('@g.us')) {
    noteMessage(chat, userOf(msg.key.participant), text)
    maybeReact(msg, text, false).catch(() => {})
  }
}

// "No uses ese sticker": prohíbe el sticker citado o, si no cita ninguno, el último que hubo en el chat.
async function maybeBanSticker(msg, content, text) {
  // "Solo úsalo con Danita": prohibido para todos menos esa persona.
  const only = text.match(/\bsolo\s+(?:[uú]salo|lo\s+usas|lo\s+puedes\s+usar|puedes\s+usarlo|mandalo|m[aá]ndaselo)\s+con\s+([a-záéíóúñ]+)/i)
  const banning = /stick/i.test(text) && /\b(no\s+(lo\s+)?(uses|usar|mandes|env[ií]es|vuelvas)|no\s+(lo\s+)?puedes\s+usar|prohib|deja\s+de\s+usar)/i.test(text)
  if (!only && !banning) return null
  const ctx = contextOf(content)
  const quoted = normalizeMessageContent(ctx?.quotedMessage)
  let id = null
  if (quoted?.stickerMessage) {
    const buffer = await downloadMedia({ key: { remoteJid: msg.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant }, message: quoted })
    id = stickerIdOf(buffer)
  } else id = lastStickerIn.get(msg.key.remoteJid)
  if (!id) return null
  if (only) {
    const keys = await keysForName(only[1])
    if (!keys.length || !(await allowOnlyFor(id, keys))) return null
    console.log(`Sticker ${id}: solo con ${only[1]} (${keys.join(', ')}).`)
    return `${id}, solo lo puedes usar con ${only[1]}`
  }
  if (!(await banSticker(id))) return null
  console.log(`Sticker ${id} prohibido.`)
  return id
}

// ---------------------------------------------------------------- conversación

const userOf = (jid) => (jid ? jidDecode(jid)?.user : null)

const contextOf = (content) =>
  content.extendedTextMessage?.contextInfo || content.stickerMessage?.contextInfo || content.imageMessage?.contextInfo || content.videoMessage?.contextInfo || content.audioMessage?.contextInfo || content.documentMessage?.contextInfo

// Si lo etiquetan respondiendo al mensaje de OTRA persona ("@bot qué opinas"), la IA tiene que ver ese
// mensaje: antes no le llegaba y contestaba "no tengo mensaje anterior". Los del bot ya están en su historial.
function quoteOf(content) {
  const ctx = contextOf(content)
  const quoted = normalizeMessageContent(ctx?.quotedMessage)
  if (!quoted || !ctx?.participant) return ''
  const me = [userOf(sock.user?.id), userOf(sock.user?.lid)].filter(Boolean)
  if (me.includes(userOf(ctx.participant))) return ''
  const said = textOf(quoted).replace(/@\d+/g, '').trim().slice(0, 300)
  const kind = quoted.stickerMessage ? 'un sticker' : quoted.imageMessage ? 'una foto' : quoted.videoMessage ? 'un video' : quoted.audioMessage ? 'una nota de voz' : ''
  if (!said && !kind) return ''
  return `[respondiendo al mensaje de ${nameOf(userOf(ctx.participant))}: ${said ? `"${said}"` : kind}]`
}

function shouldChat(chat, content) {
  if (isSilent(chat)) return false
  if (!chat.endsWith('@g.us')) return chat.endsWith('@s.whatsapp.net') || chat.endsWith('@lid')
  return isForMe(content)
}

/** ¿Etiquetan al bot o le responden? */
function isForMe(content) {
  const ctx = contextOf(content)
  const me = [userOf(sock.user?.id), userOf(sock.user?.lid)].filter(Boolean)
  const mentioned = (ctx?.mentionedJid || []).some((j) => me.includes(userOf(j)))
  const repliedToMe = me.includes(userOf(ctx?.participant))
  return mentioned || repliedToMe
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// "Escribiendo…" y similares: si WhatsApp no contesta en 5 s se sigue igual (antes podía colgar toda la fila).
const presence = (...args) => Promise.race([sock.sendPresenceUpdate(...args), wait(5000)])
const rand = (a, b) => a + Math.random() * (b - a)
// Mensajes que llegan seguidos se juntan y se contestan de una vez, como haría una persona.
const chats = new Map() // chat → { items: [{ msg, text }], timer, busy }

function queueChat(msg, text) {
  const chat = msg.key.remoteJid
  const c = chats.get(chat) || { items: [], timer: null, busy: false }
  chats.set(chat, c)
  c.items.push({ msg, text: text.replace(/@\d+/g, '').trim() || '?' })
  inChat.add(msg.key.id)
  if (c.busy && Date.now() - c.busySince > 600_000) c.busy = false // quedó pegado: se libera
  if (c.busy || c.queued) return // ya está en la fila: este mensaje se contesta junto con los otros
  clearTimeout(c.timer)
  // De madrugada tarda más, como si estuviera dormido.
  c.timer = setTimeout(() => queueAnswer(chat), rand(3000, 8000))
}

// La respuesta entra a la fila común: si está haciendo un sticker, espera y después escribe.
function queueAnswer(chat) {
  const c = chats.get(chat)
  if (!c || c.queued) return
  c.queued = true
  enqueue('responder', () => answer(chat), NORMAL).catch((err) => console.error('Error en el chat:', err.message))
}

const SEARCHING = ['no lo sé, voy a buscar', 'ni idea, déjame busco', 'no sé, ya te busco', 'espera lo busco', 'mmm no sé, voy a mirar']
async function answer(chat) {
  const c = chats.get(chat)
  c.queued = false
  if (!c?.items.length) return
  c.busy = true
  c.busySince = Date.now()
  // En grupos cada mensaje tiene su propia respuesta (nada de juntar varios y dejar alguno en visto).
  // En privado sí se juntan los que llegan seguidos (es la misma conversación).
  const items = chat.endsWith("@g.us") ? [c.items.shift()] : c.items.splice(0)
  let wasPreempted = false
  const last = items.at(-1).msg
  const group = chat.endsWith('@g.us')
  try {
    await sock.readMessages(items.map((i) => i.msg.key)).catch(() => {})
    await wait(rand(800, 2500))
    await presence('available').catch(() => {})
    const typing = () => { typingIn.add(chat); return presence('composing', chat).catch(() => {}) }
    // Mientras la IA piensa NO sale "escribiendo…": primero decide si manda texto, sticker o solo reacciona.
    const started = Date.now()
    // Cada mensaje con quién lo mandó (id de WhatsApp): el bot reconoce a cada persona por separado.
    const who = (m) => userOf(m.key.participant || m.key.remoteJid)
    const phone = (m) => userOf(m.key.participantAlt || m.key.remoteJidAlt || m.key.participant || m.key.remoteJid)
    // Antes de buscar en internet avisa, como una persona (una sola vez aunque un sticker corte la respuesta).
    const onSearch = async () => {
      if (items.at(-1).announced) return
      items.at(-1).announced = true
      const text = SEARCHING[Math.floor(Math.random() * SEARCHING.length)]
      await typing()
      await wait(rand(1500, 3000))
      await presence('paused', chat).catch(() => {})
      const sent = await sock.sendMessage(chat, { text }, group ? { quoted: last } : {})
      remember(sent?.key?.id)
    }
    const reply = await chatReply(chat, items.map((i) => ({ who: who(i.msg), phone: phone(i.msg), text: i.text })), group, { onSearch })
    console.log(`Chat ${group ? 'grupo' : 'privado'} (${((Date.now() - started) / 1000).toFixed(0)} s): "${items.map((i) => i.text).join(' / ').slice(0, 80)}" → ${JSON.stringify(reply.parts).slice(0, 120)}${reply.sticker ? ` + sticker ${reply.sticker}` : ''}${reply.reaction ? ` reacción ${reply.reaction}` : ''}`)
    // Sin texto (solo sticker o reacción): deja de "escribir" en cuanto lo decide.
    if (!reply.parts.length) {
      await presence('paused', chat).catch(() => {})
      typingIn.delete(chat)
    }

    // Nada que decir: solo reacciona al último mensaje.
    if (reply.reaction) {
      await presence('paused', chat).catch(() => {})
      const sent = await sock.sendMessage(chat, { react: { text: reply.reaction, key: last.key } }).catch(() => null)
      remember(sent?.key?.id)
    }
    // "escribiendo…" solo antes de mensajes de texto, ya decididos. El primero descuenta parte de lo que tardó la IA.
    const elapsed = Date.now() - started
    for (const [i, part] of reply.parts.entries()) {
      const typingMs = Math.max(1500, Math.min(9000, 1200 + part.length * 55) - (i === 0 ? Math.min(elapsed, 4000) : 0))
      await typing()
      await wait(typingMs)
      await presence('paused', chat).catch(() => {})
      // En grupos solo el primero cita el mensaje.
      const sent = await sock.sendMessage(chat, { text: part, linkPreview: null }, group && i === 0 ? { quoted: last } : {})
      remember(sent?.key?.id)
      if (i < reply.parts.length - 1) await wait(rand(400, 1500))
    }
    // Sticker favorito, si eligió uno.
    if (reply.sticker) {
      // Un sticker no se "escribe": apaga el escribiendo… ya.
      await presence('paused', chat).catch(() => {})
      typingIn.delete(chat)
      lastStickerIn.set(chat, reply.sticker)
      const file = await stickerFile(reply.sticker)
      if (file) {
        await wait(rand(800, 2500))
        const sent = await sendCollected(chat, reply.sticker, file, group && !reply.parts.length ? { quoted: last } : {})
        remember(sent?.key?.id)
      }
    }
    await presence('paused', chat).catch(() => {})
  } catch (err) {
    await presence('paused', chat).catch(() => {})
    if (preempted()) {
      // Lo cortó un sticker: los mensajes vuelven a la lista y la fila repite esta respuesta después.
      c.items.unshift(...items)
      c.queued = true
      wasPreempted = true
      throw err
    }
    console.error('No pude responder en el chat:', err.message)
  } finally {
    if (!wasPreempted) for (const i of items) { inChat.delete(i.msg.key.id); untrack(i.msg.key.id) }
    await presence('unavailable').catch(() => {})
    c.busy = false
    stopTyping(chat)
    // Si escribieron mientras respondía, contesta eso después.
    if (!wasPreempted && c.items.length) c.timer = setTimeout(() => queueAnswer(chat), rand(2000, 5000))
  }
}

async function react(msg, emoji) {
  const sent = await sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }).catch(() => null)
  remember(sent?.key?.id)
}

// Al actualizar o reiniciar: termina lo que está en la fila antes de apagarse (máx. 100 s).
let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  if (busy()) console.log(`Apagando: espero a que termine la fila (${queueSize()} trabajos, ahora: ${current() ?? '-'})...`)
  const done = await drain(100_000)
  for (const chat of typingIn) stopTyping(chat)
  await savePending()
  await wait(500)
  console.log(done ? 'Fila vacía, apago.' : 'La fila no terminó a tiempo, apago igual.')
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

start().catch((err) => {
  console.error('No se pudo iniciar el bot:', err)
  process.exit(1)
})

// "escribiendo…" nunca se queda pegado: si un chat no tiene nada pendiente, se apaga.
const typingIn = new Set()
function stopTyping(chat) {
  if (!typingIn.delete(chat)) return
  sock?.sendPresenceUpdate('paused', chat).catch(() => {})
}
setInterval(() => {
  for (const chat of typingIn) {
    const c = chats.get(chat)
    if (!c?.busy) stopTyping(chat)
  }
}, 10_000)

// ---------------------------------------------------------------- pendientes
// Mensajes que llegaron y todavía no se terminaron. Se guardan en disco (al apagar y cada 15 s)
// y al volver a conectar se retoman, para que nada se quede sin hacer tras un reinicio.

const PENDING_FILE = `${process.env.DATA_DIR || 'datos'}/pendientes.json`
// Última vez que el bot estuvo prendido: al volver contesta TODO lo que llegó después (sin límite de tiempo);
// lo anterior es historial viejo que WhatsApp sincroniza y no se contesta.
const ONLINE_FILE = `${process.env.DATA_DIR || 'datos'}/ultimo.json`
let lastOnline = Date.now() - 60_000
try { lastOnline = JSON.parse(readFileSync(ONLINE_FILE, 'utf8')).t - 60_000 } catch {}
setInterval(() => fs.writeFile(ONLINE_FILE, JSON.stringify({ t: Date.now() })).catch(() => {}), 20_000)
const seenIds = new Set() // para no procesar dos veces el mismo mensaje (retomado + reenviado por WhatsApp)
const pendingMsgs = new Map() // id → msg
const inChat = new Set() // ids que esperan respuesta del chat (terminan después que handleMessage)
let pendingDirty = false

function track(msg) { pendingMsgs.set(msg.key.id, msg); pendingDirty = true }
function untrack(id) { if (pendingMsgs.delete(id)) pendingDirty = true }

function process1(msg) {
  // Un mismo mensaje puede llegar dos veces (retomado tras reinicio y reenviado por WhatsApp).
  if (seenIds.has(msg.key.id)) return
  seenIds.add(msg.key.id)
  if (seenIds.size > 2000) seenIds.delete(seenIds.values().next().value)
  if (!msg.key.fromMe && msg.message) track(msg)
  handleMessage(msg)
    .catch((err) => console.error('Error con un mensaje:', err))
    .finally(() => { if (!inChat.has(msg.key.id)) untrack(msg.key.id) })
}

async function savePending() {
  pendingDirty = false
  const list = [...pendingMsgs.values()]
  if (!list.length) return fs.rm(PENDING_FILE, { force: true }).catch(() => {})
  await fs.writeFile(PENDING_FILE, JSON.stringify(list, BufferJSON.replacer)).catch(() => {})
}
setInterval(() => { if (pendingDirty) savePending() }, 15_000)

let resumed = false
async function resumePending() {
  if (resumed) return
  resumed = true
  let list = []
  try { list = JSON.parse(await fs.readFile(PENDING_FILE, 'utf8'), BufferJSON.reviver) } catch { return }
  await fs.rm(PENDING_FILE, { force: true }).catch(() => {})
  const now = Date.now()
  list = list.filter((m) => !pendingMsgs.has(m.key.id))
  if (!list.length) return
  console.log(`Retomando ${list.length} pendientes de antes del reinicio.`)
  for (const msg of list) { process1(msg); await wait(300) }
}

// Autolimpieza de consejos: baja prioridad (fila de fondo), 15 min después de prender y luego cada 6 h.
const cleanTask = () => enqueue('limpiar consejos', () => cleanAdvice()).catch(() => {})
setTimeout(cleanTask, 15 * 60_000).unref()
setInterval(cleanTask, 6 * 60 * 60_000).unref()

// Revisión de descripciones de stickers (cuando cambia el prompt de visión): de a uno, en la fila de
// fondo, empezando 2 min después de prender. Lo corta cualquier cosa más importante y sigue después.
async function reviewDescriptions() {
  const ids = await staleDescriptions().catch(() => [])
  if (!ids.length) return
  console.log(`Revisando ${ids.length} descripciones de stickers de fondo.`)
  for (const id of ids) {
    await enqueue('revisar sticker', () => redescribe(id)).catch((err) => console.error(`No pude revisar ${id}:`, err.message))
  }
  console.log('Descripciones de stickers revisadas.')
}
setTimeout(() => { reviewDescriptions() }, 2 * 60_000).unref()

// Para el chat: si el mensaje nombra un grupo en el que está el bot, sus miembros (cache de 10 min).
let groupsCache = { at: 0, list: [] }
const plainText = (t) => (t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim()
setGroupDirectory(async (text) => {
  const said = ` ${plainText(text)} `
  if (!/\bgrupo|\bquien|\bmiembro|\bpersonas|\bgente\b/.test(said)) return null
  if (Date.now() - groupsCache.at > 10 * 60_000) {
    groupsCache = { at: Date.now(), list: Object.values(await sock.groupFetchAllParticipating()) }
  }
  const g = groupsCache.list.find((x) => { const s = plainText(x.subject); return s.length >= 3 && said.includes(` ${s} `) })
  if (!g) return null
  // Cada miembro puede venir como lid o como número: se mandan todos sus ids y el chat usa el que conozca.
  const me = [sock.user?.id, sock.user?.lid].map(userOf).filter(Boolean)
  const members = g.participants.map((p) => [p.id, p.lid, p.phoneNumber, p.jid].map(userOf).filter(Boolean)).filter((ids) => ids.length && !ids.some((id) => me.includes(id)))
  return { subject: g.subject, members }
})
