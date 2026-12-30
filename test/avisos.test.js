import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { startAvisos } from '../src/avisos.js'

function setup({ groups = [{ id: '1@g.us', subject: 'ESOAMB PROYECT' }, { id: '2@g.us', subject: 'Basurero' }], fail, gap = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'av-')), sent = [], ids = [], s = { open: true }
  const sock = { groupFetchAllParticipating: async () => Object.fromEntries(groups.map((g) => [g.id, g])), sendMessage: async (jid, m) => { sent.push([jid, m]); if (fail) throw new Error('x'); return { key: { id: 'k' + sent.length } } } }
  const a = startAvisos({ dir, getSock: () => sock, isOpen: () => s.open, remember: (i) => ids.push(i), every: 1e8, gap, log: () => {} })
  const put = (n, o) => fs.writeFileSync(path.join(dir, n), typeof o === 'string' ? o : JSON.stringify({ group: 'ESOAMB PROYECT', text: 'hola', created: Date.now(), ...o }))
  return { a, dir, sent, ids, s, put, left: () => fs.readdirSync(dir) }
}
test('manda una vez, en orden y solo a ese grupo', async () => {
  const x = setup(); x.put('000002.json', { text: 'dos' }); x.put('000001.json', { text: 'uno' })
  await x.a.check(); await x.a.check(); await x.a.check()
  assert.deepEqual(x.sent.map(([j, m]) => [j, m.text]), [['1@g.us', 'uno'], ['1@g.us', 'dos']]); assert.deepEqual(x.ids, ['k1', 'k2']); assert.deepEqual(x.left(), [])
})
test('sin conexión o sin el grupo, espera', async () => {
  const x = setup(); x.put('1.json', {}); x.s.open = false; await x.a.check(); assert.equal(x.sent.length, 0); x.s.open = true; await x.a.check(); assert.equal(x.sent.length, 1)
  for (const groups of [[{ id: '2@g.us', subject: 'ESOAMB PROYECT 2' }], [{ id: '1@g.us', subject: 'ESOAMB PROYECT' }, { id: '3@g.us', subject: 'ESOAMB PROYECT' }]]) { const y = setup({ groups }); y.put('1.json', {}); await y.a.check(); assert.equal(y.sent.length, 0); assert.deepEqual(y.left(), ['1.json']) }
})
test('lo inválido o viejo se descarta y no bloquea', async () => {
  const x = setup(); x.put('1.json', 'basura'); x.put('2.json', { text: '' }); x.put('3.json', { created: Date.now() - 2 * 864e5 }); x.put('4.json', { text: 'x'.repeat(5000) }); x.put('5.json', { group: 5 }); x.put('6.json', { created: 'x' }); x.put('7.json', { text: 'bien' }); x.put('otro.json', {}); x.put('8.tmp', {})
  for (let i = 0; i < 9; i++) await x.a.check()
  assert.deepEqual(x.sent.map(([, m]) => m.text), ['bien']); assert.deepEqual(x.left().sort(), ['8.tmp', 'otro.json'])
})
test('un fallo no repite el mensaje y hay pausa entre avisos', async () => {
  const x = setup({ fail: true }); x.put('1.json', {}); await x.a.check(); await x.a.check(); assert.equal(x.sent.length, 1); assert.deepEqual(x.left(), [])
  const y = setup({ gap: 1e6 }); y.put('1.json', {}); y.put('2.json', {}); await y.a.check(); await y.a.check(); assert.equal(y.sent.length, 1)
})
test('sin carpeta no hace nada', () => assert.equal(startAvisos({ dir: '' }), null))
test('manda un .zip de la carpeta con su texto y luego lo borra', async () => {
  const x = setup(); x.put('skill.zip', 'PK'); x.put('1.json', { group: 'Basurero', text: 'toma', file: 'skill.zip' })
  await x.a.check()
  const [jid, m] = x.sent[0]
  assert.equal(jid, '2@g.us'); assert.equal(m.fileName, 'skill.zip'); assert.equal(m.caption, 'toma'); assert.equal(String(m.document), 'PK'); assert.deepEqual(x.left(), [])
})
test('un adjunto fuera de la carpeta, de otro tipo o que falta no se manda', async () => {
  const x = setup(); x.put('1.json', { file: '../x.zip' }); x.put('2.json', { file: 'creds.json' }); x.put('3.json', { file: 'falta.zip' }); x.put('4.json', { file: null })
  for (let i = 0; i < 5; i++) await x.a.check()
  assert.equal(x.sent.length, 0); assert.deepEqual(x.left(), [])
})
