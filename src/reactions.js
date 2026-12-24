// Filtro previo a la IA: mensajes que nunca merecen una reacción.
export function worthReacting(text = '') {
  const t = text.replace(/@\S+/g, '').trim()
  if (/^(j[aeji]+|x+d+)[!. ]*$/i.test(t)) return false // risa sola
  if (/https?:\/\//i.test(t) || /^[!/]/.test(t)) return false
  if (/[?¿]/.test(t)) return false
  return t.length >= 15
}
