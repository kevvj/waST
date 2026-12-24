// Nombre del paquete y autor del sticker, guardados en el bloque EXIF del WebP
// (un JSON dentro de un TIFF mínimo, tag 0x5741). Es lo que WhatsApp muestra al tocar el sticker.
// Adaptado de coelhobugado/whatsapp-figurinhas-com-som (licencia MIT).

import { randomUUID } from 'crypto'

function chunk(type, payload) {
  const header = Buffer.alloc(8)
  header.write(type, 0, 'ascii')
  header.writeUInt32LE(payload.length, 4)
  return Buffer.concat([header, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

function dimensions(webp) {
  let offset = 12
  while (offset + 8 <= webp.length) {
    const type = webp.toString('ascii', offset, offset + 4)
    const size = webp.readUInt32LE(offset + 4)
    const body = offset + 8
    if (type === 'VP8X') return { width: webp.readUIntLE(body + 4, 3) + 1, height: webp.readUIntLE(body + 7, 3) + 1 }
    if (type === 'VP8L') {
      const bits = webp.readUInt32LE(body + 1)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (type === 'VP8 ') return { width: webp.readUInt16LE(body + 6) & 0x3fff, height: webp.readUInt16LE(body + 8) & 0x3fff }
    offset = body + size + (size % 2)
  }
  return { width: 512, height: 512 }
}

/** Medidas de un sticker WebP (para el mensaje: el celular lo dibuja con esa forma), o {} si no se puede leer. */
export function stickerSize(webp) {
  if (!Buffer.isBuffer(webp) || webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') return {}
  try { return dimensions(webp) } catch { return {} }
}

export function addStickerMetadata(webp, { packName, publisher = '' }) {
  if (webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP') throw new Error('No es un WebP.')
  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': randomUUID(),
    'sticker-pack-name': packName,
    'sticker-pack-publisher': publisher,
    emojis: [''],
  }), 'utf8')
  const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x01, 0x00, 0x41, 0x57, 0x07, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x16, 0x00, 0x00, 0x00])
  tiff.writeUInt32LE(json.length, 14)
  const exif = chunk('EXIF', Buffer.concat([tiff, json]))

  const chunks = []
  let offset = 12, hasVp8x = false, hasAlpha = false
  while (offset < webp.length) {
    const type = webp.toString('ascii', offset, offset + 4), size = webp.readUInt32LE(offset + 4)
    const end = offset + 8 + size + (size % 2)
    if (type === 'ALPH' || type === 'VP8L') hasAlpha = true
    if (type !== 'EXIF') chunks.push(Buffer.from(webp.subarray(offset, end)))
    if (type === 'VP8X') hasVp8x = true
    offset = end
  }
  if (!hasVp8x) {
    // Un WebP simple no tiene cabecera extendida; se crea para poder anunciar el EXIF.
    const { width, height } = dimensions(webp)
    const vp8x = Buffer.alloc(10)
    vp8x[0] = hasAlpha ? 0x10 : 0
    vp8x.writeUIntLE(width - 1, 4, 3)
    vp8x.writeUIntLE(height - 1, 7, 3)
    chunks.unshift(chunk('VP8X', vp8x))
  }
  chunks[0][8] |= 0x08 // VP8X: bandera "tiene EXIF"
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks, exif])
  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 'ascii')
  riff.writeUInt32LE(body.length, 4)
  return Buffer.concat([riff, body])
}

export function readStickerMetadata(webp) {
  const at = webp.indexOf('EXIF', 12, 'ascii')
  if (at < 0) return undefined
  const size = webp.readUInt32LE(at + 4), payload = webp.subarray(at + 8, at + 8 + size)
  return JSON.parse(payload.subarray(22, 22 + payload.readUInt32LE(14)).toString('utf8'))
}
