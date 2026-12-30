import test from 'node:test'
import assert from 'node:assert'
import { countMessage } from '../src/tumae.js'

test('tumae: exactamente uno en cada bloque de 200 y el contador se reinicia', () => {
  let state = { every: 200 }
  const spots = new Set()
  for (let block = 0; block < 100; block++) {
    let said = 0
    for (let i = 1; i <= 200; i++) {
      const r = countMessage(state, { mentioned: true })
      state = r.state
      assert.strictEqual(state.count, i)
      if (r.say) { said++; spots.add(i) }
    }
    assert.strictEqual(said, 1)
  }
  assert.ok(spots.size > 20, 'sale en puntos distintos')
})

test('tumae: si no se pudo mandar, sale en el siguiente mensaje y no se pierde', () => {
  let r = countMessage({ every: 5, count: 4, at: 5, said: false, quiet: 0 })
  assert.ok(r.say)
  r = countMessage({ ...r.state, said: false })
  assert.ok(r.say)
  assert.strictEqual(countMessage(r.state).state.count, 1)
})

test('tumae: con 5 mensajes sin mencionar al bot no sale; espera a la siguiente mención', () => {
  const pending = { every: 200, count: 50, at: 10, said: false }
  assert.ok(countMessage({ ...pending, quiet: 3 }).say, '4 mensajes sin mención: todavía sale')
  let r = countMessage({ ...pending, quiet: 4 })
  assert.ok(!r.say, '5 mensajes sin mención: no sale')
  for (let i = 0; i < 300; i++) { r = countMessage(r.state); assert.ok(!r.say) }
  assert.ok(!countMessage(r.state, { own: true }).say, 'lo que manda el bot no cuenta como mención')
  assert.ok(countMessage(r.state, { mentioned: true }).say)
  assert.ok(!countMessage(pending).say, 'datos viejos sin quiet: espera')
})
