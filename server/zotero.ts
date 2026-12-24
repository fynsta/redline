// Zotero: the library of the Zotero app on this machine, read through its local API, and entries of it copied into the project's bibliography.
import { bibKeys, braced, scanTex, tidyBib } from './text.ts'
import { addEntry } from './texproject.ts'

const FRESH_MS = 30_000
// short: it is shown as a line of the completion list
const SETTING = 'To cite from Zotero: its Settings → Advanced → “Allow other applications…”'

let entries: { key: string; info: string; text: string }[] = []
/** What keeps a running Zotero's library away; empty too when Zotero does not run: not everyone uses it. */
let hint = ''
let fetched = 0
let fetching: Promise<void> = Promise.resolve()

/** A .bib entry without a field, however often it has it; the value's braces are counted, so one over several lines goes whole. */
function without(entry: string, field: string): string {
  const m = new RegExp(`,\\s*${field} = (?=\\{)`).exec(entry)
  const value = m ? braced(entry, m.index + m[0].length) : null
  return m && value != null ? without(entry.slice(0, m.index) + entry.slice(m.index + m[0].length + value.length + 2), field) : entry
}

async function read() {
  // REDLINE_ZOTERO: a stand-in for the app, as REDLINE_CLAUDE is one for the CLI
  const response = await fetch(`${process.env.REDLINE_ZOTERO ?? 'http://127.0.0.1:23119'}/api/users/0/items?format=bibtex`, { signal: AbortSignal.timeout(60_000) }).catch(() => null)
  const bib = response?.ok ? await response.text() : ''
  const { keys } = scanTex('zotero.bib', bib)
  const taken: string[] = []
  entries = bibKeys(bib).flatMap(({ at }, i) => {
    const next = bib.indexOf('\n@', at)
    // Without the paths of attached files and the user's notes: the project's .bib goes to other people. And through the
    // check an entry from doi.org gets: Zotero holds what web pages say of themselves, and writes a url or doi as it came
    const tidy = tidyBib(['file', 'annote'].reduce(without, bib.slice(at, next < 0 ? undefined : next)), taken)
    if (!tidy) return []
    taken.push(tidy.key)
    return [{ key: tidy.key, info: keys[i].info, text: tidy.text }]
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
