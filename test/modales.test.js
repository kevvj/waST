import test from 'node:test'
import assert from 'node:assert'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import http from 'http'
import { isCrude, scolding, repeats } from '../src/modales.js'

test('reconoce lo vulgar sin marcar lo normal', () => {
  for (const t of ['[ladea la cara y te come las chichas ]', 'te comes los 2 cosos sin despeinarte', 'le mete la pichaaa', 'qué PUTA pereza', 'me la chupas']) assert.ok(isCrude(t), t)
  for (const t of ['qué pereza', 'te comes la pizza', 'la computadora', 'salchicha y papa', 'mi mamá cocina', 'me la como mañana', 'disputa']) assert.ok(!isCrude(t), t)
})

test('reconoce los regaños', () => {
  for (const t of ['deja de ser tan grosero', 'Ey atrevido', 'no seas grosero :/', 'respeta']) assert.equal(scolding(t), 'grosero', t)
  assert.equal(scolding('no digas eso'), 'eso')
  for (const t of ['¿eres grosero?', 'no digas mentiras', 'puedes ser grosero', 'hola']) assert.equal(scolding(t), null, t)
  assert.ok(repeats('Jaja sí claro mi vida', ['sí, claro mi vida']))
  assert.ok(!repeats('ok', ['ok, listo.']))
})

test('regañado: pide perdón, no repite y no deja salir groserías', async () => {
  let answer = ''
  const seen = []
  const srv = http.createServer((q, res) => {
    let b = ''
    q.on('data', (d) => { b += d }).on('end', () => {
      const { messages } = JSON.parse(b)
      seen.push(messages)
      const short = /SERIO o CHARLA/.test(messages[0].content) ? 'CHARLA' : /SI o NO/.test(messages[0].content) ? 'NO' : answer
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ message: { content: short } }))
    })
  })
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-m-'))
  process.env.DATA_DIR = dir
  process.env.OLLAMA_URL = `http://127.0.0.1:${srv.address().port}`
  try {
    const { chatReply, listAdvice } = await import('../src/chat.js')
    const say = (text) => chatReply('g@g.us', [{ who: '188', text }], true)
    answer = '[ladea la cara y te come las chichas ]'
    assert.deepEqual((await say('jsjsjs')).parts, [])
    answer = 'eres una cosa rarísima'
    assert.deepEqual((await say('mm')).parts, ['eres una cosa rarísima'])
    assert.match((await say('deja de ser tan grosero')).parts[0], /perdón/)
    const cfg = JSON.parse(await fs.readFile(path.join(dir, 'grupos.json'), 'utf8'))['g@g.us']
    assert.equal(cfg.polite, true)
    assert.deepEqual(cfg.notSay, ['eres una cosa rarísima'])
    assert.deepEqual(await listAdvice(), [])
    seen.length = 0
    assert.deepEqual((await say('hola')).parts, [])
    const main = seen.find((m) => m.length > 2)
    assert.ok(main.at(-1).content.includes('te regañaron por grosero'))
    assert.ok(!main.some((m) => m.role === 'assistant' && /rarísima/.test(m.content)))
    answer = 'hola, ¿cómo vas?'
    assert.deepEqual((await say('buenas')).parts, ['hola, ¿cómo vas?'])
  } finally {
    srv.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
