// Muletillas: que el bot no conteste siempre con las mismas frases ("vamos ya, pero…").

export const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\bx+d+\b/g, '')
  .replace(/[^a-zñ0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()

/** Con qué arranca la frase, hasta la primera pausa ("vamos ya, pero con calma" → "vamos ya"), o null si es muy corto. */
export function opener(text) {
  const first = norm(String(text || '').trim().split(/[,.;:!?\n]/).find((s) => norm(s)) || '')
  const words = first.split(' ')
  return first.length >= 8 && words.length >= 2 && words.length <= 5 ? first : null
}

/** ¿Ya dijo esto, o algo que arranca igual? `said`: lo que ha dicho antes en el chat. */
export function isStale(text, said) {
  const t = norm(text), start = opener(text)
  return said.some((s) => (t.length >= 8 && norm(s) === t) || (start && opener(s) === start))
}

/** Arranques que ha usado 2 veces o más. */
export function worn(said) {
  const n = new Map()
  for (const s of said) { const o = opener(s); if (o) n.set(o, (n.get(o) || 0) + 1) }
  return new Set([...n].filter(([, c]) => c > 1).map(([o]) => o))
}
