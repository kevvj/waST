// Ajustes por grupo (ej. reacciones prendidas o apagadas), guardados en datos/grupos.json.

import fs from 'fs/promises'
import path from 'path'

const FILE = path.join(process.env.DATA_DIR || 'datos', 'grupos.json')
let data = null

async function load() {
  if (data) return data
  try {
    data = JSON.parse(await fs.readFile(FILE, 'utf8'))
  } catch {
    data = {}
  }
  return data
}

export async function getGroup(jid) {
  return (await load())[jid] || {}
}

export async function setGroup(jid, changes) {
  const d = await load()
  d[jid] = { ...d[jid], ...changes }
  await fs.mkdir(path.dirname(FILE), { recursive: true })
  await fs.writeFile(FILE, JSON.stringify(d, null, 2))
  return d[jid]
}

// "!silencio on": en ese chat no conversa (reacciones, stickers y comandos siguen igual).
// Síncrono para poder usarlo en cualquier filtro: los ajustes se cargan al arrancar (loadSettings).
export const loadSettings = load
export function isSilent(jid) {
  return Boolean(data?.[jid]?.silent)
}
