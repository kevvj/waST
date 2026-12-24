import test from 'node:test'
import assert from 'node:assert'
import { randomBytes } from 'crypto'
import sharp from 'sharp'
import { proto } from '@whiskeysockets/baileys'
import { installSoundDecoder, sendSoundSticker, soundOf } from '../src/sound-sticker.js'

test('el sonido de un sticker se encuentra al mandarlo y al responderle', async () => {
  installSoundDecoder()
  let sent
  const sock = {
    user: { id: '1@s.whatsapp.net' },
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' }),
    relayMessage: async (_jid, content) => { sent = content },
  }
  const sticker = await sharp({ create: { width: 64, height: 64, channels: 4, background: 'red' } }).webp().toBuffer()
  await sendSoundSticker(sock, '1@g.us', { sticker, audio: randomBytes(3000), durationMs: 2000 })
  const own = soundOf(sent.stickerMessage)
  assert.ok(own?.mediaKey?.length)

  // Alguien le responde con texto: el sticker citado llega con su sonido en el campo 134.
  const bytes = proto.Message.encode({ extendedTextMessage: { text: 'este', contextInfo: { stanzaId: 'A', quotedMessage: sent } } }).finish()
  const quoted = proto.Message.decode(bytes).extendedTextMessage.contextInfo.quotedMessage
  const got = soundOf(quoted.stickerMessage)
  assert.notStrictEqual(got, own)
  assert.deepStrictEqual(Buffer.from(got.mediaKey), Buffer.from(own.mediaKey))
  assert.strictEqual(soundOf({ fileSha256: randomBytes(32) }), null)
})
