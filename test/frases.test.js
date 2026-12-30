import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { opener, isStale, worn } from '../src/frases.js'

test('reconoce la misma muletilla con otro final', () => {
  const said = ['vamos ya, pero con calma xd', 'vamos ya, pero toma esto', 'qué pereza']
  assert.equal(opener('Vamos ya, Sebas.'), 'vamos ya')
  assert.ok(isStale('vamos ya, que te crees', said))
  assert.ok(isStale('Qué pereza xd', said))
  assert.ok(!isStale('otra vez perdiste en rocket', said))
  assert.ok(!isStale('no', ['no']))
  assert.deepEqual([...worn(said)], ['vamos ya'])
})

test('charla: cambia la muletilla por algo nuevo y no se la vuelve a mostrar al modelo', async () => {
  const seen = []
  const srv = http.createServer((q, res) => {
    let b = ''
    q.on('data', (d) => { b += d }).on('end', () => {
      const { messages } = JSON.parse(b)
      seen.push(messages)
      const sys = messages[0].content
      const content = /SERIO o CHARLA/.test(sys) ? 'CHARLA' : /inventada para este momento/.test(sys) ? 'perdiste otra vez en rocket' : 'vamos ya, pero sin ganas'
      res.end(JSON.stringify({ message: { content } }))
    })
  })
  await new Promise((r) => srv.listen(0, r))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wast-frases-'))
  const chat = '1@g.us'
  const d = Date.now()
  await fs.writeFile(path.join(dir, 'conversaciones.json'), JSON.stringify({ [chat]: [
    { r: 'a', t: 'vamos ya, pero con calma xd', d }, { r: 'u', w: '5', t: 'jugamos rocket', d }, { r: 'a', t: 'vamos ya, pero toma esto', d },
  ] }))
  process.env.DATA_DIR = dir
  process.env.OLLAMA_URL = `http://127.0.0.1:${srv.address().port}`
  const { chatReply } = await import('../src/chat.js')
  await new Promise((r) => setTimeout(r, 200))
  const out = await chatReply(chat, [{ who: '5', text: 'jaja perdimos todo' }], true)
  assert.deepEqual(out.parts, ['perdiste otra vez en rocket'])
  const main = seen.find((m) => m.length > 2)
  assert.ok(!main.some((m) => m.role === 'assistant' && /vamos ya/.test(m.content)))
  srv.close(); srv.closeAllConnections?.()
})
