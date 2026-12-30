// "tumae" de la nada (idea de Sebas): en cada bloque de N mensajes del chat (de quien sea) sale uno, en un punto al azar.
// Si nadie ha mencionado al bot en los últimos QUIET mensajes, no lo dice: espera a que vuelvan a hablarle.
// Al completar el bloque el contador vuelve a empezar. Solo en chats con `tumae` en grupos.json.

export const QUIET = 5

/** Suma un mensaje. mentioned: etiquetan al bot o le responden; own: lo mandó el bot. Devuelve { state, say }: el nuevo estado y si toca decirlo ya. */
export function countMessage({ every = 200, count = 0, at = 0, said = false, quiet = QUIET } = {}, { mentioned = false, own = false } = {}, random = Math.random) {
  // Bloque completo y ya dicho (o recién prendido): empieza otro.
  if (!at || (count >= every && said)) { count = 0; said = false; at = 1 + Math.floor(random() * every) }
  count++
  if (mentioned) quiet = 0
  else if (!own) quiet = Math.min(quiet + 1, QUIET)
  const say = !said && count >= at && quiet < QUIET
  return { state: { every, count, at, said: said || say, quiet }, say }
}
