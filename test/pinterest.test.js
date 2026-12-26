import test from 'node:test'
import assert from 'node:assert/strict'
import { pinMedia, findUrl } from '../src/links.js'

const id = '0f/19/02/0f19026ffd865cda8e4a9f0f24d9e7bb'
const meta = `<meta content="https://i.pinimg.com/736x/${id}.jpg" data-app="true" name="og:image" property="og:image"/><meta content="480" property="og:image:width"/>`

test('pin GIF: usa el GIF original del pin, no el de otro', () => {
  const html = `"https://i.pinimg.com/originals/aa/bb/cc/${'a'.repeat(32)}.gif"${meta}"https://i.pinimg.com/originals/${id}.gif"`
  assert.equal(pinMedia(html).gif, `https://i.pinimg.com/originals/${id}.gif`)
})

test('pin de imagen: original primero y la de 736 de respaldo', () => {
  const r = pinMedia(`${meta}"https://i.pinimg.com/originals/${id}.jpg"`)
  assert.equal(r.gif, null)
  assert.deepEqual(r.images, [`https://i.pinimg.com/originals/${id}.jpg`, `https://i.pinimg.com/736x/${id}.jpg`])
})

test('página sin imagen', () => assert.deepEqual(pinMedia('<html>'), { gif: null, images: [] }))

test('pinterest de otros países sin https', () => assert.equal(findUrl('!s pinterest.com.mx/pin/1'), 'https://pinterest.com.mx/pin/1'))
