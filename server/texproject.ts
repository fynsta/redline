// The LaTeX project as a whole, for the editor: its names and headings, and the changes that reach across its files.
import fs from 'node:fs'
import path from 'node:path'
import { abs, changed, perFile, readText, state, tree, writeText } from './store.ts'
import { texRoot } from './latex.ts'
import { folderOf, renameTex, scanTex, texNames, texOutline, texPath, tidyBib } from './text.ts'

const IMAGE = /\.(png|jpe?g|pdf|eps)$/i
const scan = perFile((file) => scanTex(file, readText(file)))
const sources = () => tree().filter((file) => /\.(tex|sty|cls|bib)$/i.test(file))

/** What completion, hovers and checks know about the project; only files changed since the last call are read. */
export const names = () => texNames(sources().map(scan), texRoot(), tree('', /\.(tex|png|jpe?g|pdf|eps)$/i))

export function outline() {
  const root = texRoot()
  const files = new Set(tree())
  return root ? texOutline(root, (file) => (files.has(file) ? readText(file) : null)) : []
}

/** Renames a label or .bib key in every file, and in what threads quote from them; returns how many files changed. */
export function rename(kind: 'label' | 'key', from: string, to: string) {
  if (!to || /[\s{}\\,%#~$^&"()=]/.test(to)) throw new Error('A name cannot have spaces or any of { } \\ , % # ~ $ ^ & " ( ) =')
  const { labels, keys } = names()
  if ((kind === 'label' ? labels : keys).some(({ name }) => name === to)) throw new Error(`${to} is already the name of another ${kind === 'label' ? 'label' : 'entry'}`)
  const renamed = (file: string, text: string) => renameTex(text, kind, from, to, file.endsWith('.bib'))
  let files = 0
  for (const file of sources()) {
    const text = readText(file)
    const next = renamed(file, text)
    if (next === text) continue
    writeText(file, next)
    files++
  }
  // a thread finds its place, and a proposed edit the text it replaces, by the words themselves
  for (const thread of state.threads) {
    if (thread.quote) thread.quote = renamed(thread.file, thread.quote)
    for (const edit of thread.edits) {
      if (edit.status !== 'proposed') continue
      edit.old = renamed(edit.file, edit.old)
      edit.new = renamed(edit.file, edit.new)
    }
  }
  changed()
  return { files }
}

/** Saves an image where the project keeps its figures, under a free name; returns the path \includegraphics takes. */
export function addImage(name: string, base64: string) {
  const extension = path.extname(name).toLowerCase()
  if (!IMAGE.test(extension)) throw new Error('LaTeX takes PNG, JPEG, PDF and EPS images')
  const { graphicsPaths, root } = names()
  const folder = folderOf(root ?? '')
  const inside = (dir: string) => !dir.startsWith('/') && !texPath(folder, dir).startsWith('../')
  const dir = [...graphicsPaths.filter(inside).map((dir) => dir.replace(/\/*$/, '/')), 'figures/', 'images/', 'img/', 'figs/'].find((dir) => fs.existsSync(abs(folder + dir))) ?? 'figures/'
  fs.mkdirSync(abs(folder + dir), { recursive: true })
  const base = path.basename(name, path.extname(name)).replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'image'
  let file = base + extension
  for (let n = 2; fs.existsSync(abs(folder + dir + file)); n++) file = `${base}-${n}${extension}`
  fs.writeFileSync(abs(folder + dir + file), Buffer.from(base64, 'base64'), { flag: 'wx' })
  return { path: texPath('', dir + file) }
}

/** Where a new .bib entry goes: the file in the editor if it is one, else the first the document names, else the project's first. With it, every .bib file and the keys they hold. */
function bibliography(open = '') {
  const bibs = sources().filter((file) => file.endsWith('.bib'))
  const { root, document, keys } = names()
  const named = document.flatMap((file) => scan(file).bibs).map((bib) => texPath(folderOf(root!), bib))
  const file = open.endsWith('.bib') ? open : (named.find((bib) => bibs.includes(bib)) ?? bibs[0])
  if (!file) throw new Error('The project has no .bib file to add it to')
  return { file, bibs, keys }
}

/** Writes an entry at the end of a .bib file, a blank line before it. */
function append(file: string, entry: string) {
  const bib = readText(file)
  writeText(file, bib + (!bib || bib.endsWith('\n\n') ? '' : bib.endsWith('\n') ? '\n' : '\n\n') + entry)
}

/** Adds an entry that comes with its key to the project's bibliography, unless a .bib file has that key already. */
export function addEntry(key: string, entry: string) {
  const { file, keys } = bibliography()
  const has = keys.find(({ name }) => name === key)
  if (has) return { key, file: has.file, added: false }
  append(file, entry)
  return { key, file, added: true }
}

/** Asks doi.org for a DOI's .bib entry and adds it to the project's bibliography; returns its key. */
export async function addCitation(text: string, open: string) {
  let plain = text
  // a link has its DOI escaped; a % that is no escape is left as it is
  try { plain = decodeURIComponent(text) } catch {}
  const doi = /10\.\d{4,9}\/[^\s"]+/.exec(plain)?.[0].replace(/[.,;)>]+$/, '')
  if (!doi) throw new Error('That is not a DOI: one looks like 10.1000/xyz123')
  const { file, bibs, keys } = bibliography(open)
  const known = bibs.flatMap((bib) => scan(bib).dois).find((entry) => entry.doi.toLowerCase() === doi.toLowerCase())
  if (known) return { key: known.key, file, added: false }
  const response = await fetch(`https://doi.org/${encodeURIComponent(doi).replaceAll('%2F', '/')}`, { headers: { Accept: 'application/x-bibtex' }, signal: AbortSignal.timeout(15000) })
    .catch(() => { throw new Error('doi.org did not answer') })
  if (!response.ok) throw new Error(response.status === 404 ? `doi.org does not know ${doi}` : `doi.org answered ${response.status}`)
  const entry = tidyBib(await response.text(), keys.map(({ name }) => name))
  if (!entry) throw new Error(`doi.org has no BibTeX entry for ${doi}`)
  // read only now: the file may have changed while doi.org answered
  append(file, entry.text)
  return { key: entry.key, file, added: true }
}
