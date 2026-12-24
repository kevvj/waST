// Fila del trabajo pesado, con dos carriles:
// - high: hacer stickers (lo que la gente pidió). Empieza de una, sin esperar al otro carril.
// - normal: contestarle a la gente (respuestas, notas de voz, fotos que le muestran, !resumen).
// - low: tareas de fondo (guardar/ver stickers, chistes, stickers espontáneos, reaccionar a fotos).
// Normal y low comparten un solo espacio (la IA): normal va antes y corta a low si está corriendo.
// Si llega un sticker mientras la IA está trabajando, se corta lo de la IA (libera la CPU al instante)
// y se vuelve a poner en la fila para hacerlo cuando terminen los stickers.

import { AsyncLocalStorage } from 'async_hooks'

const MAX_WAIT = 10 * 60 * 1000 // un trabajo de segundo plano que espera más de 10 min se descarta
const lanes = { high: [], normal: [], low: [] }
const running = { high: null, bg: null }
const als = new AsyncLocalStorage()

/** Agrega un trabajo. priority: 'high' para stickers; por defecto 'low'. */
// Dentro de un mismo nivel, primero lo rápido: un texto se contesta antes que una nota de voz o una foto.
const COST = { responder: 1, 'ver sticker': 2, 'robar sticker': 2, 'nota de voz': 3, 'ver foto': 4, resumen: 4 }
const costOf = (label) => COST[label] ?? 2

export function enqueue(label, fn, { priority = 'low' } = {}) {
  return new Promise((resolve, reject) => {
    const job = { label, fn, resolve, reject, queuedAt: Date.now() }
    const lane = lanes[priority]
    // Se mete antes del primero que sea más lento (los del mismo costo mantienen su orden de llegada).
    const at = lane.findIndex((j) => costOf(j.label) > costOf(label))
    if (at === -1) lane.push(job)
    else lane.splice(at, 0, job)
    // Llega un sticker: lo de segundo plano que esté corriendo se corta y se repite después.
    if (priority === 'high' && running.bg) running.bg.controller.abort()
    // Alguien espera respuesta: una tarea de fondo en curso se corta y sigue después.
    if (priority === 'normal' && running.bg?.lane === 'low') running.bg.controller.abort()
    // Dentro de las respuestas también es dinámico: si llega algo más rápido (un texto) mientras se hace
    // algo lento (ver un sticker o una foto, oír una nota de voz), lo lento se pausa y va detrás.
    if (priority === 'normal' && running.bg?.lane === 'normal' && costOf(running.bg.label) > costOf(label)) running.bg.controller.abort()
    pump()
  })
}

// Las tareas de fondo (sobre todo la visión, que no se puede cortar a la mitad) solo empiezan
// cuando el chat lleva un rato quieto, para no quitarle la CPU a las respuestas.
const IDLE_FOR_LOW = 90_000
const VISION = new Set(['ver sticker', 'guardar sticker', 'ver foto'])
let lastActivity = 0
let idleTimer = null

/** Llamar con cada mensaje que llega: aplaza las tareas de fondo. */
export function touch() {
  lastActivity = Date.now()
}

function pump() {
  if (!running.high && lanes.high.length) start('high')
  // El segundo plano espera a que no quede ningún sticker por hacer.
  if (!running.bg && !running.high && !lanes.high.length) {
    if (lanes.normal.length) start('normal')
    else if (lanes.low.length) {
      // Solo lo que usa la visión espera a que el chat se calme; reacciones y demás salen de una.
      const wait = IDLE_FOR_LOW - (Date.now() - lastActivity)
      const i = wait <= 0 ? 0 : lanes.low.findIndex((j) => !VISION.has(j.label))
      if (i >= 0) start('low', i)
      else if (!idleTimer) idleTimer = setTimeout(() => { idleTimer = null; pump() }, wait + 100)
    }
  }
}

function start(lane, index = 0) {
  const [job] = lanes[lane].splice(index, 1)
  if (lane === 'low' && Date.now() - job.queuedAt > MAX_WAIT) {
    job.reject(new Error(`"${job.label}" esperó demasiado en la fila`))
    return pump()
  }
  const controller = new AbortController()
  const slot = lane === 'high' ? 'high' : 'bg'
  running[slot] = { label: job.label, controller, lane, startedAt: Date.now(), job }
  als
    .run({ signal: controller.signal }, () => Promise.resolve().then(job.fn))
    .then(job.resolve, (err) => {
      if (controller.signal.aborted) {
        // Lo cortó un sticker: vuelve al principio del segundo plano (después de los stickers).
        console.log(`"${job.label}" en pausa; sigue después.`)
        // Vuelve a su lugar según lo que tarda: delante de los de su mismo tipo, detrás de los más rápidos.
        const back = { ...job, queuedAt: Date.now() }
        const at = lanes[lane].findIndex((j) => costOf(j.label) >= costOf(job.label))
        if (at === -1) lanes[lane].push(back)
        else lanes[lane].splice(at, 0, back)
      } else job.reject(err)
    })
    .finally(() => {
      if (running[slot]?.controller === controller) running[slot] = null
      pump()
    })
}

/** ¿El trabajo actual fue cortado por un sticker? (para devolver lo que ya había sacado de su lista) */
export const preempted = () => Boolean(als.getStore()?.signal.aborted)

/** Señal para fetch: se corta por tiempo o si un sticker interrumpe el trabajo. */
export function withJob(ms) {
  const job = als.getStore()?.signal
  return job ? AbortSignal.any([AbortSignal.timeout(ms), job]) : AbortSignal.timeout(ms)
}

/** Espera a que todo quede vacío (para apagar sin cortar un trabajo). */
// Solo espera stickers y respuestas; lo de fondo se corta (sus mensajes se retoman al volver a prender).
export async function drain(timeoutMs) {
  lanes.low.length = 0
  if (running.bg?.lane === 'low') running.bg.controller.abort()
  const important = () => lanes.high.length + lanes.normal.length + (running.high ? 1 : 0) + (running.bg?.lane === 'normal' ? 1 : 0)
  const until = Date.now() + timeoutMs
  while (important() > 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 500))
  return important() === 0
}

/** Trabajos pendientes, incluyendo los que están corriendo. */
export const queueSize = () => lanes.high.length + lanes.normal.length + lanes.low.length + (running.high ? 1 : 0) + (running.bg ? 1 : 0)
export const busy = () => queueSize() > 0
export const current = () => [running.high?.label, running.bg?.label].filter(Boolean).join(' + ') || null

// Vigía: si algo se queda pegado en la fila, lo dice en el registro (para encontrar el porqué).
setInterval(() => {
  const now = Date.now()
  for (const slot of ['high', 'bg']) {
    const r = running[slot]
    if (r && now - r.startedAt > 600_000) {
      // Pegado de verdad (más de 10 min): se suelta para que la fila siga; el trabajo se da por perdido.
      console.log(`Fila: "${r.label}" se quedó pegado ${Math.round((now - r.startedAt) / 1000)} s; lo suelto para que siga la fila.`)
      running[slot] = null
      r.job.reject(new Error('se quedó pegado'))
      pump()
    } else if (r && now - r.startedAt > 120_000) {
      console.log(`Fila: "${r.label}" lleva ${Math.round((now - r.startedAt) / 1000)} s corriendo; esperan: ${['high', 'normal', 'low'].map((l) => `${l}=${lanes[l].map((j) => j.label).join('/') || '-'}`).join(' ')}`)
    }
  }
}, 60_000).unref()

/** ¿Hay algo importante (stickers o respuestas) en curso o esperando? Lo de fondo no cuenta. */
export const pressing = () => lanes.high.length + lanes.normal.length + (running.high ? 1 : 0) + (running.bg && running.bg.lane !== 'low' ? 1 : 0) > 0
