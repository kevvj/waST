// Modales: qué no puede decir nunca el bot y cómo reconocer que lo están regañando por grosero.
// Va por código porque el modelo copia las groserías del grupo aunque se le pida que no.

const plain = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/([a-z])\1{2,}/g, '$1').replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim()

const CRUDE = [
  /\b(vergas?|vrga|pichas?|penes?|pollas?|culos?|culit[oa]s?|tetas?|teton[ae]s?|chichas|nalgas?|nalgon[ae]s?|vaginas?|coños?|sexo|sexuales?|porno|follar\w*|mamadas?|mamar\w*|semen|orgasmos?)\b/,
  /\b(put[oa]s?|hijueputas?|hpt?a?|malparid[oa]s?|gonorreas?|mierdas?|pendej[oa]s?|maric[oa]s?|maricon(es)?|zorras?|nigg?as?|nigg?ers?|kys|matate)\b/,
  // Frases con doble sentido hechas de palabras normales.
  /\b(me|te|se)\s+l[ao]s?\s+(chup|mam|met|pel)(a|as|o|e|es|en|an)\b/,
  /\bte\s+com(e|es|en|iste|erias?)\s+l[oa]s\s+(\w+\s+)?cosos\b/,
  /\bladea\s+la\s+cara\b/,
]

/** ¿El texto es vulgar, sexual o un insulto fuerte? */
export const isCrude = (text) => { const t = plain(text); return CRUDE.some((re) => re.test(t)) }

const RUDE = /\b(groser[oa]s?|atrevid[oa]|irrespetuos[oa]|vulgar(es)?|morbos[oa]|pervertid[oa]|asqueros[oa]|respeta(me|la|lo|nos)?|mas\s+respeto|falta\s+de\s+respeto|no\s+(me\s+)?faltes\s+al\s+respeto|pide(le|me)?\s+(disculpas|perdon))\b/
const DROP_IT = /\b(no\s+(vuelvas\s+a\s+decir|digas|diga|repitas)\s+(mas\s+)?(eso|esas?\s+cosas?|cosas\s+asi|asi)|deja\s+de\s+decir\s+(eso|esas\s+cosas))\b/

/** Regaño por lo que dijo: 'grosero' (le reclaman los modales), 'eso' ("no digas eso") o null. */
export function scolding(text) {
  const t = plain(text)
  if (/\?\s*$/.test(String(text || '').trim()) || t.length > 160) return null
  // "No seas grosero" es regaño; "puedes ser grosero" es permiso.
  if (RUDE.test(t) && !/\b(puedes|podes|quiero\s+que|vuelve\s+a)\s+(ser|seas)\b/.test(t)) return 'grosero'
  return DROP_IT.test(t) ? 'eso' : null
}

/** ¿`text` repite alguna de las frases que le pidieron no volver a decir? */
export function repeats(text, phrases = []) {
  const t = plain(text)
  return t.length > 0 && phrases.map(plain).some((p) => p.length >= 8 && (t.includes(p) || (t.length >= 8 && p.includes(t))))
}
