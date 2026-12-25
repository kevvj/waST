// "tumae" de la nada (idea de Sebas): en cada bloque de N respuestas sale uno, en un punto al azar.
// Al completar el bloque el contador vuelve a empezar. Solo en chats con `tumae` en grupos.json.

/** Suma una respuesta. Devuelve { state, say }: el nuevo estado y si toca decirlo ya. */
export function countReply({ every = 200, count = 0, at = 0, said = false } = {}, random = Math.random) {
  // Bloque completo y ya dicho (o recién prendido): empieza otro.
  if (!at || (count >= every && said)) { count = 0; said = false; at = 1 + Math.floor(random() * every) }
  count++
  const say = !said && count >= at
  return { state: { every, count, at, said: said || say }, say }
}
