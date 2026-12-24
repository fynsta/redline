// The LaTeX project as a whole, for the editor: its names and headings, and the changes that reach across its files.
import fs from 'node:fs'
import path from 'node:path'
import { abs, changed, perFile, project, readText, state, tree, writeText } from './store.ts'
import { checkoutTo } from './git.ts'
import { buildAside, buildDir, run, texRoot, wholeBuild } from './latex.ts'
import { checkBib, checkTex, thinEntries, todosIn, unmentioned, wording, type Finding, type Issue } from './texcheck.ts'
import { countWords, findIn, folderOf, lineOf, renameTex, scanTex, stripComments, texNames, texOutline, texPath, tidyBib, type Query } from './text.ts'

const IMAGE = /\.(png|jpe?g|pdf|eps)$/i
const scan = perFile((file) => scanTex(file, readText(file)))
const sources = () => tree().filter((file) => /\.(tex|sty|cls|bib)$/i.test(file))

/** What completion, hovers and checks know about the project; only files changed since the last call are read. */
export const names = () => texNames(sources().map(scan), texRoot(), tree('', /\.(tex|png|jpe?g|pdf|eps)$/i))

const wordsIn = perFile((file) => countWords(readText(file)))
/** The document's headings, and how many words it has gained today. */
export function outline() {
  const root = texRoot()
  if (!root) return { headings: [], today: 0 }
  const files = new Set(tree())
  const headings = texOutline(root, (file) => (files.has(file) ? readText(file) : null))
  const words = names().document.reduce((sum, file) => sum + wordsIn(file), 0)
  const date = new Date().toLocaleDateString('sv')
  if (state.day?.date !== date || state.day.root !== root) {
    state.day = { date, root, words }
    changed()
  }
  return { headings, today: words - state.day.words }
}

const todosOf = perFile((file) => todosIn(readText(file)))
/** Every note to come back to, the document's files first and in reading order. */
export function todos() {
  const { document } = names()
  const files = sources().filter((file) => !file.endsWith('.bib'))
  return [...document, ...files.filter((file) => !document.includes(file))].flatMap((file) => todosOf(file).map((todo) => ({ file, ...todo })))
}

/** What to look at before handing the document in, by kind; only kinds with something in them. */
export async function check() {
  const { root, pdf, warnings } = await wholeBuild()
  const known = names()
  const { document } = known
  const texts = document.map((file) => ({ file, text: readText(file) }))
  const bibs = [...new Set(document.flatMap((file) => scan(file).bibs).map((bib) => texPath(folderOf(root), bib)))].filter((bib) => sources().includes(bib))
  const wrong = (file: string, findings: Finding[]) => {
    const line = lineOf(readText(file))
    return findings.filter((found) => found.severity === 'warning').map((found): Issue => ({ file, line: line(found.from), message: found.message }))
  }
  const groups: { title: string; issues: Issue[] }[] = [
    { title: 'Build', issues: pdf ? [] : [{ file: root, line: 0, message: 'The PDF does not build; what follows may be out of date' }] },
    { title: 'References and files', issues: [...document.flatMap((file) => wrong(file, checkTex(file, scan(file).uses, known))), ...bibs.flatMap((file) => wrong(file, checkBib(file, readText(file), known)))] },
    { title: 'Figures and tables', issues: texts.flatMap(({ file, text }) => unmentioned(file, text, known.refs)) },
    { title: 'Bibliography', issues: bibs.flatMap((file) => thinEntries(file, readText(file), known.cites)) },
    { title: 'To-dos left', issues: todos().filter(({ file }) => document.includes(file)).map(({ file, line, text }) => ({ file, line, message: text })) },
    { title: 'Layout and warnings from LaTeX', issues: warnings },
    { title: 'Wording', issues: wording(texts) },
  ]
  return groups.filter((group) => group.issues.length)
}

const MAX_MATCHES = 1000
/** Every place `query` is found in the project's files. */
export function search(query: Query) {
  const matches: ({ file: string } & ReturnType<typeof findIn>[number])[] = []
  for (const file of tree()) {
    for (const match of findIn(readText(file), query)) {
      if (matches.length === MAX_MATCHES) return { matches, more: true }
      // the line around it is only for show: one without breaks can be the whole file
      matches.push({ file, ...match, before: match.before.slice(-60), after: match.after.slice(0, 100) })
    }
  }
  return { matches, more: false }
}

/** The last replacement across files: each file's text before and after it. */
let lastReplace: { file: string; before: string; after: string }[] = []
/** Replaces the matches of `query` picked in `places`, all of them or, when a file has changed since they were found, none. */
export function replace(query: Query, places: { file: string; from: number; text: string }[]) {
  const done = [...new Set(places.map((place) => place.file))].map((file) => {
    const before = readText(file)
    const matches = findIn(before, query)
    const picked = places.filter((place) => place.file === file).map((place) => {
      const match = matches.find((m) => m.from === place.from && m.text === place.text)
      if (!match) throw new Error(`${file} has changed since the search; search again`)
      return match
    })
    const after = picked.sort((a, b) => b.from - a.from).reduce((text, match) => text.slice(0, match.from) + match.becomes + text.slice(match.to), before)
    return { file, before, after }
  })
  for (const { file, after } of done) writeText(file, after)
  // as the file reads back: a notebook is written as cells, not as this text
  lastReplace = done.map(({ file, before }) => ({ file, before, after: readText(file) }))
  return { files: done.length }
}
/** Takes the last replacement back, unless one of its files has been changed since. */
export function undoReplace() {
  if (!lastReplace.length) throw new Error('There is no replacement to undo')
  const moved = lastReplace.filter(({ file, after }) => !fs.existsSync(abs(file)) || readText(file) !== after)
  if (moved.length) throw new Error(`${moved.map(({ file }) => file).join(', ')} changed since the replacement; nothing was undone`)
  for (const { file, before } of lastReplace) writeText(file, before)
  const files = lastReplace.length
  lastReplace = []
  return { files }
}

/** Files made for a download, by the name the browser asks for. */
export const made = new Map<'marked' | 'export', string>()
/** An empty folder beside the build's. */
function freshFolder(name: string) {
  const dir = `${buildDir()}-${name}`
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** The document as a PDF that marks what was added and deleted since commit `sha`. */
export async function markedPdf(sha: string) {
  const root = texRoot()
  if (!root) throw new Error('The project has no LaTeX document')
  if (!(await run('latexdiff', ['--version'], project.root)).ok) throw new Error('This needs latexdiff. Install it with “sudo tlmgr install latexdiff” or “brew install latexdiff”')
  const dir = freshFolder('marked')
  const old = path.join(dir, 'old')
  await checkoutTo(sha, old)
  if (!fs.existsSync(path.join(old, root))) throw new Error(`${root} is not in that commit`)
  // --flatten: both versions with their \input files in one; run where \input finds them
  const { ok, out, stdout } = await run('latexdiff', ['--flatten', '--encoding=utf8', path.join(old, root), abs(root)], path.dirname(abs(root)), 60000)
  if (!ok) throw new Error(`latexdiff failed: ${out.trim().split('\n').at(-1)}`)
  const tex = path.join(dir, 'marked.tex')
  fs.writeFileSync(tex, stdout)
  const pdf = await buildAside(tex)
  if (!pdf) throw new Error('LaTeX could not build the marked-up document. An older or newer commit may work')
  made.set('marked', pdf)
}

/** The document as a zip for arXiv or a journal: only the files it reads, without comments, with its finished bibliography. */
export async function exportZip() {
  const { root, pdf, files } = await wholeBuild()
  if (!pdf) throw new Error('The PDF does not build; fix that before exporting')
  const base = path.dirname(abs(root))
  const { document } = names()
  const bibs = document.flatMap((file) => scan(file).bibs).map((bib) => abs(texPath(folderOf(root), bib))).filter((file) => fs.existsSync(file))
  const all = new Set([abs(root), ...files, ...bibs])
  // the .bib files too: one that leads out of the folder would be written outside the export; and where links lead,
  // or a project from someone else could have a private file packed
  const inside = (file: string, folder: string) => file.startsWith(folder + path.sep)
  const outside = [...all].filter((file) => !inside(file, base) || !inside(fs.realpathSync(file), fs.realpathSync(base)))
  if (outside.length) throw new Error(`${outside.map((file) => path.relative(project.root, file)).join(', ')} is outside the folder of ${root}, or a link to a file that is; copy it into the folder to export it`)
  const dir = freshFolder('export')
  const folder = path.join(dir, 'files')
  const packed: string[] = []
  const put = (name: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true })
    fs.writeFileSync(path.join(folder, name), content)
    packed.push(name)
  }
  for (const file of all) put(path.relative(base, file), file.endsWith('.tex') ? stripComments(fs.readFileSync(file, 'utf8')) : fs.readFileSync(file))
  // arXiv does not run BibTeX
  const bbl = pdf.replace(/\.pdf$/, '.bbl')
  if (fs.existsSync(bbl)) put(path.basename(bbl), fs.readFileSync(bbl))
  const zip = path.join(dir, 'export.zip')
  const { ok, out } = await run('zip', ['-r', '-X', zip, '.'], folder)
  if (!ok) throw new Error(`zip failed: ${out.trim()}`)
  made.set('export', zip)
  return { files: packed.sort() }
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
