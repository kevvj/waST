// Notas de voz → texto, con Whisper (servicio `whisper` del compose, en CPU).
import { withJob } from './queue.js'

const WHISPER_URL = process.env.WHISPER_URL || 'http://localhost:9000'

/** Transcribe un audio (ogg/opus de WhatsApp u otro). Devuelve el texto o '' si no se entendió. */
export async function transcribe(buffer) {
  const form = new FormData()
  form.append('audio_file', new Blob([buffer]), 'nota.ogg')
  const res = await fetch(`${WHISPER_URL}/asr?encode=true&task=transcribe&language=es&output=txt`, {
    method: 'POST',
    body: form,
    signal: withJob(240_000),
  })
  if (!res.ok) throw new Error(`whisper respondió ${res.status}`)
  return (await res.text()).replace(/\s+/g, ' ').trim().slice(0, 1000)
}
