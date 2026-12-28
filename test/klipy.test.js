import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'

process.env.DATA_DIR = os.tmpdir()
const { downloadLink } = await import('../src/links.js')

test('Klipy bloqueado: explica qué hacer en vez de decir que el link no es público', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Just a moment...', { status: 403, headers: { 'content-type': 'text/html' } }))
  await assert.rejects(downloadLink('https://klipy.com/gifs/algo-5'), /Klipy no deja.*Descarga el GIF/)
})
