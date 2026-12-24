// Zotero: the library of the Zotero app on this machine, read through its local API, and entries of it copied into the project's bibliography.
import { bibKeys, scanTex } from './text.ts'
import { addEntry } from './texproject.ts'

const FRESH_MS = 30_000
// short: it is shown as a line of the completion list
const SETTING = 'To cite from Zotero: its Settings → Advanced → “Allow other applications…”'

let entries: { key: string; info: string; text: string }[] = []
/** What keeps a running Zotero's library away; empty too when Zotero does not run: not everyone uses it. */
let hint = ''
let fetched = 0
let fetching: Promise<void> = Promise.resolve()

async function read() {
  // REDLINE_ZOTERO: a stand-in for the app, as REDLINE_CLAUDE is one for the CLI
  const response = await fetch(`${process.env.REDLINE_ZOTERO ?? 'http://127.0.0.1:23119'}/api/users/0/items?format=bibtex`, { signal: AbortSignal.timeout(60_000) }).catch(() => null)
  const bib = response?.ok ? await response.text() : ''
  const { keys } = scanTex('zotero.bib', bib)
  entries = bibKeys(bib).map(({ at }, i) => {
    const next = bib.indexOf('\n@', at)
    // without the paths of attached files: they are this machine's, and the project's .bib goes to other people
    return { key: keys[i].name, info: keys[i].info, text: bib.slice(at, next < 0 ? undefined : next).trim().replace(/,\n\s*file = \{.*\}(?=,?\n)/g, '') + '\n' }
  })
  hint = !response || response.ok ? '' : response.status === 403 ? SETTING : `Zotero answered ${response.status}`
  // asked again at once after a failure: Zotero may have been started or set up since
  if (!response?.ok) fetched = 0
}

/** What \cite completion offers from Zotero: the library last read, which is read again when 30 s old. */
export async function library() {
  if (Date.now() - fetched > FRESH_MS) {
    fetched = Date.now()
    // shortcut: Zotero exports the whole library each time; ask for ?since=<version> if a big one makes Zotero slow
    fetching = read().catch(() => { fetched = 0 })
  }
  // Zotero takes seconds over a big library: the entries from last time do meanwhile
  if (!entries.length) await fetching
  return { entries: entries.map(({ key, info }) => ({ key, info })), hint }
}

/** Copies an entry of the library into the project's bibliography. */
export async function cite(key: string) {
  await library()
  const entry = entries.find((entry) => entry.key === key)
  if (!entry) throw new Error(`Zotero has no entry ${key}`)
  return addEntry(key, entry.text)
}
