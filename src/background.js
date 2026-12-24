// Quitar el fondo: la IA da una primera máscara y aquí se limpia (manchas sueltas, huecos, bordes).

import sharp from 'sharp'

const MAX_SIDE = 1024 // el sticker es de 512: más grande solo tarda más

let removeFn = null
async function aiCut(png) {
  // Se carga solo cuando se usa: el modelo de IA tarda en iniciar.
  if (!removeFn) removeFn = (await import('@imgly/background-removal-node')).removeBackground
  // "medium": "small" dejaba manchas en el fondo y huecos en el dibujo (18-dic-2026), y no es más rápido.
  const blob = await removeFn(new Blob([png], { type: 'image/png' }), { model: 'medium', output: { format: 'image/png' } })
  return Buffer.from(await blob.arrayBuffer())
}

/** Grupos de píxeles vecinos que cumplen `test`: [{ pixels, border }] (border: toca el borde de la imagen). */
function regions(width, height, test) {
  const seen = new Uint8Array(width * height), out = []
  for (let start = 0; start < seen.length; start++) {
    if (seen[start] || !test(start)) continue
    const pixels = [start]
    let border = false
    seen[start] = 1
    for (let n = 0; n < pixels.length; n++) {
      const i = pixels[n], x = i % width, y = (i - x) / width
      if (!x || !y || x === width - 1 || y === height - 1) border = true
      for (const j of [x ? i - 1 : -1, x < width - 1 ? i + 1 : -1, y ? i - width : -1, y < height - 1 ? i + width : -1]) {
        if (j >= 0 && !seen[j] && test(j)) { seen[j] = 1; pixels.push(j) }
      }
    }
    out.push({ pixels, border })
  }
  return out
}

/**
 * Limpia la máscara de la IA. `rgba`: imagen original; `ai`: transparencia que dio la IA (0-255).
 * Devuelve la transparencia final y, con fondo liso, le quita a `rgba` el color del fondo en el filo.
 */
export function cleanMask(rgba, ai, width, height) {
  const total = width * height
  // Bordes suaves pero sin velos: lo casi transparente desaparece y lo casi opaco queda opaco.
  const alpha = Uint8Array.from(ai, (a) => {
    const t = Math.min(1, Math.max(0, (a - 60) / 130))
    return Math.round(255 * t * t * (3 - 2 * t))
  })

  // Fondo liso: el borde de la imagen es casi de un solo color.
  const edge = []
  for (let x = 0; x < width; x += 2) edge.push(x, (height - 1) * width + x)
  for (let y = 0; y < height; y += 2) edge.push(y * width, y * width + width - 1)
  const mean = [0, 1, 2].map((c) => edge.reduce((s, i) => s + rgba[i * 4 + c], 0) / edge.length)
  const dist = (i) => Math.hypot(rgba[i * 4] - mean[0], rgba[i * 4 + 1] - mean[1], rgba[i * 4 + 2] - mean[2])
  const spread = edge.reduce((s, i) => s + dist(i), 0) / edge.length
  const flat = spread < 6
  if (spread < 18) {
    // Solo se borra el color del fondo que llega hasta el borde: lo de adentro (ojos, dientes) se queda.
    const outside = new Uint8Array(total)
    for (const r of regions(width, height, (i) => dist(i) < (alpha[i] > 230 ? 25 : 50))) {
      if (r.border) for (const i of r.pixels) outside[i] = 1
    }
    for (let i = 0; i < total; i++) {
      if (outside[i]) { alpha[i] = 0; continue }
      // Fondo del todo liso: lo que no es fondo es dibujo, aunque la IA dude.
      if (flat && !(ai[i] < 40 && dist(i) < 25)) alpha[i] = 255
    }
    // Filo (2 px junto al fondo): es mezcla de dibujo y fondo. Se calcula cuánto hay de cada uno comparando con
    // el dibujo de al lado, y se le quita el color del fondo: si no, queda una línea blanca alrededor.
    const original = Uint8Array.from(rgba)
    const far = (i) => Math.hypot(original[i * 4] - mean[0], original[i * 4 + 1] - mean[1], original[i * 4 + 2] - mean[2])
    for (let i = 0; i < total; i++) {
      if (!alpha[i]) continue
      const x = i % width, y = (i - x) / width
      let near = false, most = 0
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        if (x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= height) continue
        const j = i + dy * width + dx
        if (outside[j]) { if (Math.abs(dx) + Math.abs(dy) <= 2) near = true } else most = Math.max(most, far(j))
      }
      if (!near || most < 40) continue
      const part = Math.min(1, far(i) / most)
      if (part > 0.9) continue
      alpha[i] = Math.min(alpha[i], Math.round(255 * part))
      for (let c = 0; c < 3; c++) rgba[i * 4 + c] = Math.max(0, Math.min(255, Math.round((original[i * 4 + c] - (1 - part) * mean[c]) / Math.max(part, 0.1))))
    }
  }

  // Manchas sueltas fuera y huecos pequeños dentro.
  const solid = regions(width, height, (i) => alpha[i] > 100)
  const biggest = solid.reduce((m, r) => Math.max(m, r.pixels.length), 0)
  for (const r of solid) if (r.pixels.length < biggest * (flat ? 0.0003 : 0.01)) for (const i of r.pixels) alpha[i] = 0
  for (const r of regions(width, height, (i) => alpha[i] <= 200)) {
    if (!r.border && r.pixels.length < biggest * 0.01 && !(flat && r.pixels.every((i) => dist(i) < 25))) for (const i of r.pixels) alpha[i] = 255
  }
  // Lo que ya era transparente en el original sigue transparente.
  for (let i = 0; i < total; i++) alpha[i] = Math.min(alpha[i], rgba[i * 4 + 3])
  return alpha
}

/** Imagen → PNG sin fondo. */
export async function removeBackground(input) {
  const png = await sharp(input).rotate().resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().png().toBuffer()
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  // Con transparencia, la IA recibe la imagen sobre blanco (si no, ve negro donde no hay nada).
  const ai = await sharp(await aiCut(await sharp(png).flatten({ background: '#fff' }).png().toBuffer()))
    .resize(info.width, info.height, { fit: 'fill' }).ensureAlpha().extractChannel(3).raw().toBuffer()
  const alpha = cleanMask(data, ai, info.width, info.height)
  for (let i = 0; i < alpha.length; i++) data[i * 4 + 3] = alpha[i]
  return sharp(data, { raw: info }).png().toBuffer()
}
