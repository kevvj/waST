// Avisos del tablero: cada .json de la carpeta compartida se manda al grupo que diga. Solo texto y solo a grupos.
// Un aviso se manda una vez como mucho: se aparta (.enviando) antes de mandarlo.
import fs from 'fs/promises'
import path from 'path'

const DAY = 24 * 60 * 60_000
const GAP = 20_000

// Lo que puede impedir que un mensaje llegue: solo admins, comunidad, o el bot ya fuera.
const describe = (g) => `[…${g.id.slice(-10)} personas:${g.participants?.length ?? '?'} soloAdmins:${!!g.announce} comunidad:${!!g.isCommunity} anuncios:${!!g.isCommunityAnnounce} subgrupo:${!!g.linkedParent} modo:${g.addressingMode || '?'}]`

export function startAvisos({ dir, getSock, isOpen, remember, expect, every = 5000, gap = GAP, log = console.log }) {
  if (!dir) return null
  let groups = { at: 0, list: [] }
  let lastSent = 0, running = false, warned = '', looked = !expect

  async function findGroup(name) {
    const search = () => groups.list.filter((g) => (g.subject || '').trim() === name)
    if (!search().length && Date.now() - groups.at > 60_000 || Date.now() - groups.at > 10 * 60_000) {
      groups = { at: Date.now(), list: Object.values(await getSock().groupFetchAllParticipating()) }
    }
    const found = search()
    if (found.length === 1) { warned = ''; return found[0].id }
    if (found.length > 1) log('Avisos: ' + found.map(describe).join(' '))
    const why = found.length ? 'hay varios grupos llamados' : 'el bot no está en el grupo'
    if (warned !== why + name) log(`Avisos: ${why} "${name}".`)
    warned = why + name
    return null
  }

  async function check() {
    if (running || !isOpen() || Date.now() - lastSent < gap) return
    running = true
    try {
      // Al arrancar solo comprueba que está en el grupo; no manda nada.
      if (!looked) { const id = await findGroup(expect); looked = true; if (id) log(`Avisos: listo para el grupo "${expect}". ${describe(groups.list.find((g) => g.id === id))}`) }
      const files = (await fs.readdir(dir)).filter((f) => /^\d{1,15}\.json$/.test(f)).sort()
      if (!files.length) return
      const file = path.join(dir, files[0])
      let aviso = null
      const st = await fs.lstat(file)
      if (st.isFile() && st.size < 20_000) { try { aviso = JSON.parse(await fs.readFile(file, 'utf8')) } catch {} }
      const ok = aviso && typeof aviso.group === 'string' && aviso.group.trim() && typeof aviso.text === 'string' && aviso.text.trim() && aviso.text.length <= 4000
      if (!ok || !(Date.now() - aviso.created < DAY)) { log(`Avisos: descarto ${files[0]} (${ok ? 'muy viejo' : 'no es válido'}).`); await fs.rm(file, { force: true, recursive: true }); return }
      const jid = await findGroup(aviso.group.trim())
      if (!jid || !jid.endsWith('@g.us') || !isOpen()) return
      const taken = file.replace(/json$/, 'enviando')
      await fs.rename(file, taken)
      lastSent = Date.now()
      try {
        const sent = await getSock().sendMessage(jid, { text: aviso.text, linkPreview: null })
        remember(sent?.key?.id)
        log(`Avisos: mandado ${files[0]}.`)
      } catch (err) {
        log(`Avisos: no se pudo mandar ${files[0]}: ${err.message}`)
      }
      await fs.rm(taken, { force: true })
    } catch (err) {
      if (warned !== err.message) log('Avisos: ' + err.message)
      warned = err.message
    } finally { running = false }
  }

  const timer = setInterval(check, every)
  timer.unref?.()
  return { check, stop: () => clearInterval(timer) }
}
