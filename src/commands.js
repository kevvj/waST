// Interpreta el texto que acompaña a una imagen o video, o un comando suelto.

import { findUrl, withScheme } from './links.js'

export const MAX_TEXT = 40

export const HELP = [
  '*waST – comandos*',
  'Manda imagen, GIF, video o link (o el comando solo y te pido el archivo):',
  '',
  '*!s* o *!sticker* – sticker (video con sonido, hasta 15 s)',
  '*!mudo* – sin sonido',
  '*!full* – sin recortar, con su forma',
  '*!largo* – video completo hasta 15 s (baja calidad si pesa)',
  '*!zoom* – agranda un sticker pequeño (respondiéndole)',
  '*!sinfondo* – quita el fondo',
  '*!texto Hola* – con texto abajo (*!sinfondo Hola* también)',
  '*!audio* – sticker con el audio que quieras (respondiendo a un sticker, le cambia el sonido; también puedes usar el de otro sticker)',
  '*!cancelar* – cancela',
  '',
  '🧠 *!palabras* · *!olvida palabra* · *!consejos* · *!borrarconsejo 2*',
  '',
  '😂 *!reacciones on/off* · *!stickers on/off* (en grupos)',
  '🤫 *!silencio on/off* – deja de chatear (lo demás sigue igual)',
  '',
  '🤖 *!resumen* – resume el grupo',
  '*!regaño* – revisa en qué se equivocó y aprende',
  '*!estado* – qué está haciendo',
  '',
  '🔗 Links de X, TikTok (también fotos con música), Reddit, Instagram o GIF; *.webp* como archivo.',
  '🎤 Entiende notas de voz y busca en internet lo que no sabe.',
].join('\n')

/**
 * Devuelve el comando o null si el mensaje no es para el bot.
 * { action: 'help' | 'cancel' | 'sticker', removeBg, text, mute, withAudio, url, explicit }
 */
export function parseCommand(body = '') {
  const raw = body.trim()
  const lower = raw.toLowerCase()

  // Solo los comandos que muestra !ayuda.
  if (lower === '!ayuda') return { action: 'help', explicit: true }
  if (lower === '!cancelar') return { action: 'cancel', explicit: true }
  if (lower === '!palabras') return { action: 'words', explicit: true }
  if (lower === '!consejos') return { action: 'advice', explicit: true }
  if (lower === '!estado') return { action: 'status', explicit: true }
  if (lower === '!resumen') return { action: 'summary', explicit: true }
  const scold = raw.trim().match(/^!rega[ñn]o\b\s*(.*)$/is)
  if (scold) return { action: 'scold', note: scold[1].trim(), explicit: true }
  const stk = lower.match(/^!stickers(?:\s+(on|off|si|sí|no))?$/)
  if (stk) return { action: 'stickers', value: stk[1] ? /^(on|si|sí)$/.test(stk[1]) : null, explicit: true }
  const quiet = lower.match(/^!silencio(?:\s+(on|off|si|sí|no))?$/)
  if (quiet) return { action: 'silence', value: quiet[1] ? /^(on|si|sí)$/.test(quiet[1]) : null, explicit: true }
  const react = lower.match(/^!reacciones(?:\s+(on|off|si|sí|no))?$/)
  if (react) return { action: 'reactions', value: react[1] ? /^(on|si|sí)$/.test(react[1]) : null, explicit: true }
  const delAdvice = lower.match(/^!borrarconsejo\s+(\d+)$/)
  if (delAdvice) return { action: 'delAdvice', n: Number(delAdvice[1]), explicit: true }
  const forget = raw.match(/^!olvida\s+(.+)$/is)
  if (forget) return { action: 'forget', word: forget[1], explicit: true }

  // "link !s": el link antes del comando vale igual que después.
  const after = raw.match(/^([^!].*?)\s+!(s|sticker|sinfondo|texto|mudo|audio|full|zoom|largo)(?=\s|$)(.*)$/is)
  const before = after && findUrl(after[1])
  if (before) return parseCommand(`!${after[2]} ${before} ${after[3]}`)

  const match = raw.match(/^!(s|sticker|sinfondo|texto|mudo|audio|full|zoom|largo)(?:\s+(.*))?$/is)
  if (match) {
    const cmd = match[1].toLowerCase() === 'sticker' ? 's' : match[1].toLowerCase()
    let rest = withScheme(match[2] || '')
    const url = findUrl(rest)
    if (url) rest = rest.replace(url, ' ')
    const text = ['texto', 'sinfondo', 'audio'].includes(cmd) ? cleanText(rest) : ''
    return {
      action: 'sticker',
      removeBg: cmd === 'sinfondo',
      text,
      mute: cmd === 'mudo',
      withAudio: cmd === 'audio',
      whole: cmd === 'full',
      enlarge: cmd === 'zoom',
      long: cmd === 'largo',
      url,
      explicit: true,
    }
  }

  return null
}

function cleanText(text) {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
}
