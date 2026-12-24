// Envío de stickers con sonido.
// Adaptado de coelhobugado/whatsapp-figurinhas-com-som (licencia MIT).
//
// WhatsApp lo representa como un StickerMessage que lleva un AudioMessage en el campo 26,
// envuelto en un FutureProofMessage en el campo 134 de Message:
//
//   Message
//    └─ 134 FutureProofMessage
//         └─ 1 Message
//              └─ 26 StickerMessage (WebP animado)
//                   └─ 26 AudioMessage (Ogg/Opus + streamingSidecar)
//
// Esos campos no existen en el protobuf de Baileys 7.0.0-rc14, así que los bytes se arman aquí.
// Viene de ingeniería inversa: puede dejar de funcionar si WhatsApp cambia el formato.

import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'crypto'
import { generateWAMessageFromContent, getMediaKeys, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys'

const FIELD_STICKER = 26
const FIELD_STICKER_AUDIO = 26
const FIELD_SOUND_WRAPPER = 134
const FIELD_FUTURE_PROOF_MESSAGE = 1
const SIDECAR_CHUNK = 64 * 1024

// Marca el Message que debe salir con el formato de sonido. Es un Symbol para sobrevivir
// a los `{ ...message }` que hace Baileys; protobufjs ignora las claves Symbol.
const SOUND_STICKER_BYTES = Symbol.for('wast.sound-sticker')

function varint(value) {
  const bytes = []
  do {
    let byte = value % 128
    value = Math.floor(value / 128)
    if (value) byte |= 0x80
    bytes.push(byte)
  } while (value)
  return Buffer.from(bytes)
}

const lengthField = (field, payload) => Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload])

function buildWrapper(sticker, audio) {
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(sticker).finish(),
    lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audio).finish()),
  ])
  return lengthField(FIELD_FUTURE_PROOF_MESSAGE, lengthField(FIELD_STICKER, stickerBytes))
}

let encoderInstalled = false
// Cambia proto.Message.encode: las mensajes marcados mandan el campo 134 en vez del 26; el resto pasa igual.
function installEncoder() {
  if (encoderInstalled) return
  const original = proto.Message.encode
  proto.Message.encode = function encode(message, writer) {
    const wrapper = message?.[SOUND_STICKER_BYTES]
    if (!wrapper) return original.call(proto.Message, message, writer)
    // stickerMessage queda en el objeto solo para que Baileys marque mediatype="sticker".
    const { stickerMessage: _visible, ...rest } = message
    const out = original.call(proto.Message, rest, writer)
    out.uint32(FIELD_SOUND_WRAPPER * 8 + 2).bytes(wrapper)
    return out
  }
  encoderInstalled = true
}

// streamingSidecar: HMAC-SHA256 recortado a 10 bytes por cada bloque de 64 KiB del audio cifrado.
async function streamingSidecar(audio, mediaKey, fileEncSha256) {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio')
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()])
  const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10)
  const hash = createHash('sha256').update(encrypted).update(mac).digest()
  if (hash.length !== fileEncSha256.length || !timingSafeEqual(hash, Buffer.from(fileEncSha256))) {
    throw new Error('El audio cifrado no coincide con el que se subió.')
  }
  const parts = []
  for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start)
    parts.push(createHmac('sha256', macKey).update(previous).update(encrypted.subarray(start, start + SIDECAR_CHUNK)).digest().subarray(0, 10))
  }
  return Buffer.concat(parts)
}

/** Sube el WebP animado y el audio Ogg/Opus, arma el mensaje con sonido y lo envía. */
export async function sendSoundSticker(sock, jid, { sticker, audio, durationMs, quoted, width = 512, height = 512 }) {
  const options = { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 60_000 }
  const visual = await prepareWAMessageMedia({ sticker, isAnimated: true, width, height }, options)
  const sound = await prepareWAMessageMedia({ audio, mimetype: 'audio/ogg; codecs=opus', seconds: Math.max(1, Math.ceil(durationMs / 1000)) }, options)
  const audioMessage = sound.audioMessage
  if (!visual.stickerMessage || !audioMessage?.mediaKey || !audioMessage.fileEncSha256) throw new Error('No se pudieron preparar los archivos.')
  audioMessage.streamingSidecar = await streamingSidecar(audio, audioMessage.mediaKey, audioMessage.fileEncSha256)

  const message = generateWAMessageFromContent(jid, visual, { userJid: sock.user.id, quoted })
  const content = message.message
  content.stickerMessage.isAnimated = true
  content[SOUND_STICKER_BYTES] = buildWrapper(content.stickerMessage, audioMessage)
  rememberSound(content.stickerMessage, audioMessage) // para poder usar luego el sonido de los que manda el bot

  installEncoder()
  await sock.relayMessage(jid, content, { messageId: message.key.id })
  return message.key.id
}

// ---------------------------------------------------------------- stickers con sonido que llegan
// Baileys no conoce el campo 134 y lo descarta al leer el mensaje. Se envuelve proto.Message.decode para
// rescatarlo: el sticker visible se pone en stickerMessage (así el bot lo ve como cualquier sticker) y su
// audio queda guardado aparte, buscable por el sha256 del archivo del sticker.

const incomingSounds = new Map() // fileSha256 base64 → AudioMessage
const MAX_SOUNDS = 200

function rememberSound(sticker, audio) {
  if (!sticker?.fileSha256?.length) return
  incomingSounds.set(Buffer.from(sticker.fileSha256).toString('base64'), audio)
  while (incomingSounds.size > MAX_SOUNDS) incomingSounds.delete(incomingSounds.keys().next().value)
}

// Primer campo length-delimited con ese número, o null.
function readField(buf, wanted) {
  let pos = 0
  const vint = () => {
    let out = 0, mul = 1, byte
    do {
      if (pos >= buf.length) throw new Error('fin')
      byte = buf[pos++]
      out += (byte & 0x7f) * mul
      mul *= 128
    } while (byte & 0x80)
    return out
  }
  while (pos < buf.length) {
    const key = vint(), field = Math.floor(key / 8), wire = key % 8
    if (wire === 0) vint()
    else if (wire === 1) pos += 8
    else if (wire === 5) pos += 4
    else if (wire === 2) {
      const len = vint()
      if (field === wanted) return buf.subarray(pos, pos + len)
      pos += len
    } else return null
  }
  return null
}

function rescue(bytes, msg) {
  const wrapper = readField(bytes, FIELD_SOUND_WRAPPER)
  const inner = wrapper && readField(wrapper, FIELD_FUTURE_PROOF_MESSAGE)
  const stickerBytes = inner && readField(inner, FIELD_STICKER)
  if (!stickerBytes) return
  const sticker = proto.Message.StickerMessage.decode(stickerBytes)
  const audioBytes = readField(stickerBytes, FIELD_STICKER_AUDIO)
  if (!msg.stickerMessage) msg.stickerMessage = sticker
  if (audioBytes) rememberSound(sticker, proto.Message.AudioMessage.decode(audioBytes))
}

let decoderInstalled = false
export function installSoundDecoder() {
  if (decoderInstalled) return
  const original = proto.Message.decode
  proto.Message.decode = function decode(reader, length) {
    // Puede llegar un buffer (mensaje de arriba) o un Reader (Message anidado, ej. deviceSentMessage).
    let bytes = null
    try {
      if (reader instanceof Uint8Array) bytes = reader
      else if (reader?.buf) bytes = reader.buf.subarray(reader.pos, length === undefined ? reader.len : reader.pos + length)
    } catch { bytes = null }
    const msg = original.call(proto.Message, reader, length)
    if (bytes) try { rescue(bytes, msg) } catch { /* formato raro: se deja como venía */ }
    return msg
  }
  decoderInstalled = true
}

/** El AudioMessage de un sticker con sonido recibido o mandado por el bot, o null. */
export function soundOf(stickerMessage) {
  const sha = stickerMessage?.fileSha256
  return sha?.length ? incomingSounds.get(Buffer.from(sha).toString('base64')) || null : null
}
