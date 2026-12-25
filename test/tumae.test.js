import test from 'node:test'
import assert from 'node:assert'
import { countReply } from '../src/tumae.js'

test('tumae: exactamente uno en cada bloque de 200 y el contador se reinicia', () => {
  let state = { every: 200 }
  const spots = new Set()
  for (let block = 0; block < 100; block++) {
    let said = 0
    for (let i = 1; i <= 200; i++) {
      const r = countReply(state)
      state = r.state
      assert.strictEqual(state.count, i)
      if (r.say) { said++; spots.add(i) }
    }
    assert.strictEqual(said, 1)
  }
  assert.ok(spots.size > 20, 'sale en puntos distintos')
})

test('tumae: si no se pudo mandar, sale en la siguiente respuesta y no se pierde', () => {
  let r = countReply({ every: 5, count: 4, at: 5, said: false })
  assert.ok(r.say)
  r = countReply({ ...r.state, said: false })
  assert.ok(r.say)
  assert.strictEqual(countReply(r.state).state.count, 1)
})
