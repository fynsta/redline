// Pure text operations, shared by server and client.

export function occurrences(doc: string, needle: string): number[] {
  const found: number[] = []
  if (!needle) return found
  for (let i = doc.indexOf(needle); i !== -1; i = doc.indexOf(needle, i + 1)) found.push(i)
  return found
}

/** Offset of `needle`: the occurrence nearest `hint`, or the only one. -1 if absent, or ambiguous without a hint. */
export function locate(doc: string, needle: string, hint?: number): number {
  const found = occurrences(doc, needle)
  if (found.length === 0) return -1
  if (found.length === 1) return found[0]
  if (hint === undefined) return -1
  return found.reduce((best, i) => (Math.abs(i - hint) < Math.abs(best - hint) ? i : best))
}

/** The text now between two anchors, null when either is gone. An empty anchor is the start or the end of `doc`. */
export function between(doc: string, before: string, after: string, hint?: number): string | null {
  const start = before ? locate(doc, before, hint) : 0
  if (start < 0) return null
  const from = start + before.length
  const to = after ? doc.indexOf(after, from) : doc.length
  return to < 0 ? null : doc.slice(from, to)
}

export function replaceAt(doc: string, at: number, length: number, replacement: string): string {
  return doc.slice(0, at) + replacement + doc.slice(at + length)
}

/** Lengths of the prefix and suffix two strings share, never overlapping. */
export function commonEnds(a: string, b: string): { prefix: number; suffix: number } {
  const max = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < max && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < max - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  return { prefix, suffix }
}

export type Conflict = { start: number; end: number; ours: string; base: string | null; theirs: string }

/** Git conflict blocks in `doc` (merge or diff3 style), with their character ranges. */
export function parseConflicts(doc: string): Conflict[] {
  const conflicts: Conflict[] = []
  const lines = doc.match(/[^\n]*\n|[^\n]+$/g) ?? []
  let offset = 0
  let open: { start: number; ours: string; base: string | null; theirs: string; part: 'ours' | 'base' | 'theirs' } | null = null
  for (const line of lines) {
    if (!open && line.startsWith('<<<<<<< ')) {
      open = { start: offset, ours: '', base: null, theirs: '', part: 'ours' }
    } else if (open && open.part === 'ours' && line.startsWith('||||||| ')) {
      open.part = 'base'
      open.base = ''
    } else if (open && open.part !== 'theirs' && /^=======\r?\n?$/.test(line)) {
      open.part = 'theirs'
    } else if (open && open.part === 'theirs' && line.startsWith('>>>>>>> ')) {
      conflicts.push({ start: open.start, end: offset + line.length, ours: open.ours, base: open.base, theirs: open.theirs })
      open = null
    } else if (open) {
      if (open.part === 'base') open.base += line
      else open[open.part] += line
    }
    offset += line.length
  }
  return conflicts
}

/** `doc` with its n-th conflict block replaced by `resolutions[n]`. */
export function resolveConflicts(doc: string, resolutions: string[]): string {
  const conflicts = parseConflicts(doc)
  if (conflicts.length !== resolutions.length) throw new Error(`${conflicts.length} conflicts, ${resolutions.length} resolutions`)
  let out = doc
  for (let i = conflicts.length - 1; i >= 0; i--) {
    let text = resolutions[i]
    if (text && !text.endsWith('\n')) text += '\n'
    out = replaceAt(out, conflicts[i].start, conflicts[i].end - conflicts[i].start, text)
  }
  return out
}

export type Change = { kind: 'same' | 'del' | 'add'; text: string }

// shortcut: above this many word pairs (about 1000 words a side) the whole middle is one change; a linear-space diff would lift it
const MAX_WORD_PAIRS = 4_000_000

/** What turns `a` into `b`, word by word, a deletion before the addition that replaces it. A word is a run of blanks or of anything else. */
export function diffWords(a: string, b: string): Change[] {
  const x = a.match(/\s+|\S+/g) ?? []
  const y = b.match(/\s+|\S+/g) ?? []
  let start = 0
  while (start < x.length && start < y.length && x[start] === y[start]) start++
  let endX = x.length
  let endY = y.length
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) { endX--; endY-- }
  const n = endX - start
  const m = endY - start

  const steps: Change[] = []
  if (n * m > MAX_WORD_PAIRS) steps.push({ kind: 'del', text: x.slice(start, endX).join('') }, { kind: 'add', text: y.slice(start, endY).join('') })
  else {
    // common[i][j]: how many words the rests of both middles, from i and from j, have in common in order
    const common = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--) common[i][j] = x[start + i] === y[start + j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1])
    for (let i = 0, j = 0; i < n || j < m; ) {
      if (i < n && j < m && x[start + i] === y[start + j]) {
        steps.push({ kind: 'same', text: x[start + i] })
        i++
        j++
      } else if (i < n && (j === m || common[i + 1][j] >= common[i][j + 1])) steps.push({ kind: 'del', text: x[start + i++] })
      else steps.push({ kind: 'add', text: y[start + j++] })
    }
  }

  const changes: Change[] = []
  const same = (text: string) => {
    if (!text) return
    if (changes.at(-1)?.kind === 'same') changes.at(-1)!.text += text
    else changes.push({ kind: 'same', text })
  }
  let del = ''
  let add = ''
  const close = () => {
    if (del) changes.push({ kind: 'del', text: del })
    if (add) changes.push({ kind: 'add', text: add })
    del = add = ''
  }
  same(x.slice(0, start).join(''))
  steps.forEach((step, k) => {
    if (step.kind === 'del') del += step.text
    else if (step.kind === 'add') add += step.text
    // a blank between two changed words joins them: a rewritten phrase reads better whole than shredded word by word
    else if ((del || add) && !step.text.trim() && steps[k + 1] && steps[k + 1].kind !== 'same') { del += step.text; add += step.text }
    else { close(); same(step.text) }
  })
  close()
  same(x.slice(endX).join(''))
  return changes
}

export type DiffPart = { kind: 'same' | 'add' | 'del' | 'hunk' | 'file'; text: string; /** of a hunk: the line of its first change in the new text */ line?: number }

const WORD_DIFF: Record<string, DiffPart['kind']> = { ' ': 'same', '~': 'same', '+': 'add', '-': 'del' }

/** The parts of a `git diff --no-prefix --word-diff=porcelain`. Each file opens with its name and each hunk with the line of its first change; '~' ends a line. */
export function parseWordDiff(diff: string): DiffPart[] {
  const parts: DiffPart[] = []
  let file: DiffPart | undefined
  // the hunk whose first change is still to come
  let opening: DiffPart | undefined
  let inHunk = false
  for (const line of diff.split('\n')) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(line)
    const kind = WORD_DIFF[line[0]]
    if (line.startsWith('diff --git ')) {
      inHunk = false
      // without prefixes this line names the file twice; a rename is named by its "rename to" line
      file = { kind: 'file', text: /^(.+) \1$/.exec(line.slice(11))?.[1] ?? line.slice(11) }
      parts.push(file)
    } else if (hunk) {
      inHunk = true
      // a hunk that deletes the whole file starts at +0
      opening = { kind: 'hunk', text: '', line: Math.max(1, Number(hunk[1])) }
      parts.push(opening)
    } else if (line.startsWith('rename from ')) parts.push({ kind: 'hunk', text: `Renamed from ${line.slice(12)}` })
    else if (line.startsWith('rename to ') && file) file.text = line.slice(10)
    else if (line.startsWith('Binary files ')) parts.push({ kind: 'same', text: 'Binary file changed\n' })
    else if (inHunk && kind) {
      if (kind !== 'same') opening = undefined
      else if (line === '~' && opening) opening.line!++
      parts.push({ kind, text: line === '~' ? '\n' : line.slice(1) })
    }
  }
  for (const part of parts) if (part.line) part.text = `Line ${part.line}`
  return parts
}

/** A word diff read the other way round: what going from the new text back to the old one would change. */
export function reverseDiff(parts: DiffPart[]): DiffPart[] {
  const back = parts.map((p): DiffPart => (p.kind === 'add' ? { ...p, kind: 'del' } : p.kind === 'del' ? { ...p, kind: 'add' } : p))
  // a deletion still comes before the addition that replaces it
  for (let i = 0; i + 1 < back.length; i++) {
    if (back[i].kind !== 'add' || back[i + 1].kind !== 'del') continue
    const addition = back[i]
    back[i] = back[i + 1]
    back[++i] = addition
  }
  return back
}

/** A file's two-letter `git status` code in a word. */
export const statusWord = (code: string) =>
  /U|AA|DD/.test(code) ? 'conflict' : /[?A]/.test(code) ? 'new' : code.includes('D') ? 'deleted' : code.includes('R') ? 'renamed' : 'changed'

/** A git diff cut to about `limit` characters without one file crowding out another: short files stay whole, long ones share the rest equally. */
export function fitDiff(diff: string, limit: number): string {
  const files = diff.split(/^(?=diff --git )/m)
  const keep: number[] = []
  let left = limit
  // shortest first, so what a short file leaves unused goes to the longer ones
  files.map((_, i) => i).sort((a, b) => files[a].length - files[b].length).forEach((i, done) => {
    keep[i] = Math.min(files[i].length, Math.floor(left / (files.length - done)))
    left -= keep[i]
  })
  return files.map((file, i) => (keep[i] < file.length ? `${file.slice(0, keep[i])}\n[cut off]\n` : file)).join('')
}

/** The arguments of the \include commands in LaTeX source, as written; commented-out lines are left out. */
export const includeArgs = (tex: string) => [...tex.matchAll(/^[^%\n]*?\\include\{([^}]+)\}/gm)].map((m) => m[1].trim())

/** The text inside the braces that open at `at`, braces nested in it kept; null when they do not close. */
export function braced(text: string, at: number): string | null {
  if (text[at] !== '{') return null
  for (let i = at + 1, depth = 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '{') depth++
    else if (text[i] === '}' && !--depth) return text.slice(at + 1, i)
  }
  return null
}

/** LaTeX with its comments blanked out: every other character stays where it was. */
export const uncomment = (tex: string) => tex.replace(/(?<!\\)%.*$/gm, (comment) => ' '.repeat(comment.length))

/** Commands whose argument names a \label: \ref, \eqref, \cref, \autoref…, but not \href. */
export const isRef = (command: string) => /ref$/i.test(command) && !/^(hyper|h)ref$/.test(command)
/** Commands whose argument names .bib keys: \cite, \citep, \parencite, \nocite…, but not \citestyle and the like. */
export const isCite = (command: string) => /cite/i.test(command) && !/style|command|setup|reset/i.test(command)
/** Commands whose argument names a file. */
export const isFile = (command: string) => /^(input|include|includegraphics)$/.test(command)

export type TexUse = { kind: 'label' | 'ref' | 'cite' | 'input' | 'graphic'; name: string; from: number; to: number }

/** Every place LaTeX defines a label or names a label, a .bib key or a file, with where the name is. No argument crosses a blank line. */
export function texUses(tex: string): TexUse[] {
  const uses: TexUse[] = []
  for (const m of tex.matchAll(/\\([A-Za-z]+)\*?(?=[[{(])/g)) {
    const command = m[1]
    // \hyperref[label]{text}, \crefrange{a}{b} and \cites{a}{b} take their names elsewhere than in one pair of braces
    const range = /^c(page)?refrange$/i.test(command)
    const kind = command === 'label' ? 'label' : isRef(command) || range || command === 'hyperref' ? 'ref' : isCite(command) ? 'cite' : command === 'includegraphics' ? 'graphic' : isFile(command) ? 'input' : null
    if (!kind) continue
    let left = range ? 2 : /cites$/i.test(command) ? Infinity : 1
    const group = /\[((?:(?!\n\s*\n)[^\]])*)\]|\{((?:(?!\n\s*\n)[^{}])*)\}|\([^)\n]*\)/y
    group.lastIndex = m.index + m[0].length
    for (let g = group.exec(tex); g && left > 0; g = group.exec(tex)) {
      const names = command === 'hyperref' ? g[1] : g[2]
      if (names === undefined) {
        // \hyperref{...} is another command's form of it, without a label
        if (command === 'hyperref') break
        continue
      }
      left--
      let from = g.index + 1
      // a file name may have a comma in it, a label or key may not
      for (const part of kind === 'ref' || kind === 'cite' ? names.split(',') : [names]) {
        const name = part.trim()
        // #1 and \name: the argument of a macro being defined, not a name
        const start = from + part.indexOf(name)
        if (name && !/[#\\]/.test(name)) uses.push({ kind, name, from: start, to: start + name.length })
        from += part.length + 1
      }
    }
  }
  return uses
}

/** The name a match ends with, its first group, and where that is. */
const nameAtEnd = (m: RegExpExecArray) => ({ name: m[1], from: m.index + m[0].length - m[1].length, to: m.index + m[0].length })
/** The keys a .bib file defines, with where each is and where its entry starts. */
export const bibKeys = (bib: string) =>
  [...bib.matchAll(/@(?!comment|string|preamble)\w+\s*\{\s*([^,\s]+)(?=\s*,)/gi)].map((m) => ({ ...nameAtEnd(m), at: m.index }))

/** `text` with a label or .bib key renamed wherever it is defined or used, comments included. */
export function renameTex(text: string, kind: 'label' | 'key', from: string, to: string, bib = false) {
  if (bib && kind === 'label') return text
  const places = bib
    ? [...bibKeys(text), ...[...text.matchAll(/\b(?:crossref|xref)\s*=\s*[{"]\s*([^}",\s]+)/gi)].map(nameAtEnd)]
    : texUses(text).filter((use) => (kind === 'key' ? use.kind === 'cite' : use.kind === 'label' || use.kind === 'ref'))
  return places.filter((place) => place.name === from).sort((a, b) => b.from - a.from)
    .reduce((renamed, place) => renamed.slice(0, place.from) + to + renamed.slice(place.to), text)
}

const NOT_PROSE = String.raw`equation|align|gather|multline|eqnarray|displaymath|math|tikzpicture|lstlisting|verbatim|tabular`
/** Only the prose of LaTeX: math, code, tables, commands and arguments that are names are blanked out with a character no word has, so every other stays where it was. */
export const prose = (tex: string) => {
  const blank = (text: string) => text.replace(/[^\n]/g, '\0')
  return uncomment(tex)
    .replace(new RegExp(String.raw`\\begin\{(${NOT_PROSE})(\*?)\}[\s\S]*?\\end\{\1\2\}`, 'g'), blank)
    .replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|(?<!\\)\$(?:\\.|[^$\\])*\$/g, blank)
    .replace(/\\(?!hyperref)(?:label|\w*ref|\w*cite\w*|begin|end|input|include|includegraphics|bibliography\w*|url|href|[vh]space|usepackage)\*?(?:\[[^\]]*\])*\{[^{}]*\}/g, blank)
    .replace(/\\[A-Za-z@]+\*?(?:\[[^\]]*\])*/g, blank)
}
/** How many words of prose LaTeX has. */
export const countWords = (tex: string) => prose(tex).match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0

/** The project path of a file LaTeX names: it looks from `folder`, '' or ending in '/', where it runs. */
export function texPath(folder: string, name: string) {
  let path = (folder + name.trim()).replace(/(^|\/)(?:\.\/)+/g, '$1')
  // a path out of a folder and back, chapters/../x, as the project lists it
  while (/[^/.][^/]*\/\.\.\//.test(path)) path = path.replace(/[^/.][^/]*\/\.\.\//, '')
  return path
}
/** The folder LaTeX runs in: the root file's. */
export const folderOf = (file: string) => file.slice(0, file.lastIndexOf('/') + 1)
/** The project path of the .tex file an \input or \include names, with or without its extension. */
export const inputPath = (root: string | null, name: string) => texPath(folderOf(root ?? ''), name.trim().replace(/\.tex$/, '') + '.tex')
/** Turns an offset into a line number, counted from 1. */
export function lineOf(text: string) {
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return (offset: number) => {
    let low = 0, high = starts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (starts[mid] <= offset) low = mid
      else high = mid - 1
    }
    return low + 1
  }
}
/** A .bib field's value with its braces and quotes taken off. */
export function bibField(entry: string, name: string) {
  const m = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*`, 'i').exec(entry)
  if (!m) return ''
  const at = m.index + m[0].length
  const value = entry[at] === '{' ? braced(entry, at) : entry[at] === '"' ? entry.slice(at + 1, entry.indexOf('"', at + 1)) : /^[^,}\s]+/.exec(entry.slice(at))?.[0]
  return (value ?? '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
}

/** What one .tex or .bib file adds to what the editor knows about a LaTeX project. */
export function scanTex(file: string, text: string) {
  const labels: { name: string; file: string; line: number; context: string }[] = []
  const keys: { name: string; file: string; line: number; info: string }[] = []
  const commands: string[] = []
  const envs: string[] = []
  const macros: Record<string, string> = {}
  const dois: { doi: string; key: string }[] = []
  const line = lineOf(text)
  if (file.endsWith('.bib')) {
    for (const { name, at } of bibKeys(text)) {
      const next = text.indexOf('\n@', at)
      const entry = text.slice(at, next < 0 ? undefined : next)
      const [author, year, title, doi] = ['author', 'year', 'title', 'doi'].map((field) => bibField(entry, field))
      if (doi) dois.push({ doi: doi.replace(/^.*?(?=10\.)/, ''), key: name })
      keys.push({ name, file, line: line(at), info: author || title ? `${author}${year ? ` (${year})` : ''}. ${title}` : '' })
    }
    return { file, labels, keys, commands, envs, macros, uses: [], graphicsPaths: [], bibs: [], dois }
  }
  const tex = uncomment(text)
  const lines = text.split('\n')
  const uses = texUses(tex)
  for (const use of uses) {
    if (use.kind !== 'label') continue
    const at = line(use.from)
    labels.push({ name: use.name, file, line: at, context: lines[at - 1].trim() })
  }
  for (const m of tex.matchAll(/\\((?:re)?newcommand\*?|providecommand\*?|DeclareMathOperator\*?|def)\s*(\{\s*)?\\([A-Za-z]+)\s*\}?\s*(\[\d\])?(\[[^\]]*\])?\s*/g)) {
    commands.push(m[3])
    // a body only where it follows the name: \def\x#1{...} has none the preview could use
    const body = braced(tex, m.index + m[0].length)
    if (body != null) macros['\\' + m[3]] = m[1].startsWith('DeclareMathOperator') ? `\\operatorname{${body}}` : body
  }
  for (const m of tex.matchAll(/\\(?:newenvironment|newtheorem)\*?\{([^}]+)\}/g)) envs.push(m[1].trim())
  const graphicsPaths = [...tex.matchAll(/\\graphicspath\s*\{((?:\s*\{[^{}]*\})+)/g)].flatMap((m) => [...m[1].matchAll(/\{([^{}]*)\}/g)].map((path) => path[1].trim()))
  const bibs = [...tex.matchAll(/\\(?:bibliography|addbibresource)(?:\[[^\]]*\])?\{([^}]+)\}/g)].flatMap((m) => m[1].split(',').map((name) => name.trim().replace(/\.bib$/, '') + '.bib'))
  return { file, labels, keys, commands, envs, macros, uses, graphicsPaths, bibs, dois }
}

export type TexNames = ReturnType<typeof texNames>

/**
 * What the editor knows about a LaTeX project: where each \label and .bib key is and which are used, the commands and
 * environments it defines, the macros among those that the math preview can expand, and the files \input can name.
 * `files`: every .tex file and image of the project.
 */
export function texNames(scans: ReturnType<typeof scanTex>[], root: string | null = null, files: string[] = []) {
  const unique = (names: string[]) => [...new Set(names)]
  const used = (kind: string) => unique(scans.flatMap((scan) => scan.uses.filter((use) => use.kind === kind).map((use) => use.name)))
  // the files the root reads: a label twice is a mistake only within one document
  const document: string[] = []
  const byFile = new Map(scans.map((scan) => [scan.file, scan]))
  const walk = (file: string) => {
    const scan = byFile.get(file)
    if (!scan || document.includes(file)) return
    document.push(file)
    for (const use of scan.uses) if (use.kind === 'input') walk(inputPath(root, use.name))
  }
  if (root) walk(root)
  return {
    labels: scans.flatMap((scan) => scan.labels),
    keys: scans.flatMap((scan) => scan.keys),
    refs: used('ref'),
    cites: used('cite'),
    commands: unique(scans.flatMap((scan) => scan.commands)),
    envs: unique(scans.flatMap((scan) => scan.envs)),
    macros: Object.assign({}, ...scans.map((scan) => scan.macros)) as Record<string, string>,
    graphicsPaths: unique(scans.flatMap((scan) => scan.graphicsPaths)),
    root,
    document,
    files,
  }
}

/** Whether a file that \input, \include or \includegraphics names is there; true too where the project cannot tell. */
export function fileExists(use: Pick<TexUse, 'kind' | 'name'>, names: Pick<TexNames, 'root' | 'files' | 'graphicsPaths'>) {
  const folder = folderOf(names.root ?? '')
  // quotes let a name have spaces
  const name = use.name.replaceAll('"', '')
  // outside the project, or an extension the project's list leaves out; example-image comes with TeX
  if (!names.root || /^(\/|~)|^example-(image|grid)|\.(mps|ps|jp2|jbig2|jb2)$/.test(name) || texPath(folder, name).startsWith('../')) return true
  if (use.kind === 'input') return /\.(?!tex$)\w+$/.test(name) || names.files.includes(inputPath(names.root, name))
  const files = new Set(names.files.map((file) => file.toLowerCase()))
  return ['', ...names.graphicsPaths].some((path) => ['', '.pdf', '.png', '.jpg', '.jpeg', '.eps'].some((extension) => files.has(texPath(folder, path + name + extension).toLowerCase())))
}

// accents and letters, text styles, the math found in titles, and what Zotero writes for \ ~ ^ | < > { }; LaTeX runs what a .bib file says, so nothing else keeps its backslash
const BIB_COMMANDS = new Set(`b c d H k r t u v i j l L o O aa AA ae AE oe OE ss textit textbf textsc textrm textsubscript textsuperscript emph
mathrm mathbf mathit mathcal mathbb mathsf mathfrak text sqrt frac times cdot pm sim approx leq geq infty rightarrow to ell hbar prime circ
alpha beta gamma delta epsilon varepsilon zeta eta theta iota kappa lambda mu nu xi pi rho sigma tau upsilon phi varphi chi psi omega
Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega textendash textemdash textquoteright textquoteleft
textbackslash textasciitilde textasciicircum textbar textless textgreater vphantom`.split(/\s+/))
/**
 * A .bib entry from doi.org or Zotero, one field a line, under a key that is not in `taken`; null when it is no entry.
 * Written anew from fields read strictly: BibTeX goes on after a mistake at the next @, so a malformed entry could hide a second one.
 */
export function tidyBib(entry: string, taken: string[]) {
  const head = /^\s*@(\w+)\s*\{\s*([^,\s{}"#%@]+)\s*,/.exec(entry)
  if (!head || /^(preamble|string|comment)$/i.test(head[1])) return null
  const fields: string[] = []
  let at = head[0].length
  while (!/^\s*\}\s*$/.test(entry.slice(at))) {
    const name = /^\s*[A-Za-z][\w-]*\s*=\s*/.exec(entry.slice(at))
    if (!name) return null
    at += name[0].length
    let end = at
    if (entry[at] === '{' || entry[at] === '"') {
      // BibTeX counts escaped braces too, and ends a quoted value at a quote outside braces
      let depth = 0
      do {
        if (entry[end] === '{') depth++
        else if (entry[end] === '}' && --depth < 0) return null
        end++
        if (end > entry.length) return null
      } while (entry[at] === '{' ? depth : depth || entry[end] !== '"')
      if (entry[at] === '"') end++
    } else end += /^\w*/.exec(entry.slice(at))![0].length
    if (end === at) return null
    fields.push(name[0].trimStart() + entry.slice(at, end))
    at = end
    // no # that puts strings together, nothing but a comma or the end
    const next = /^\s*(?:,|(?=\}\s*$))/.exec(entry.slice(at))
    if (!next) return null
    at += next[0].length
  }
  if (!fields.length) return null
  // ^^5c is a backslash to TeX
  let body = fields.join(',\n  ').replace(/\^{2,}/g, '^')
  // again until nothing changes: \i\nput is \input once \nput has lost its backslash
  for (let before = ''; before !== body; ) {
    before = body
    body = body.replace(/\\([A-Za-z]+|[^A-Za-z])/g, (command, name) => (/[A-Za-z]/.test(name) && !BIB_COMMANDS.has(name) ? name : command))
  }
  const base = head[2].replace(/[^\w:.-]/g, '') || 'entry'
  let key = base
  for (let n = 2; taken.includes(key); n++) key = `${base}-${n}`
  return { key, text: `@${head[1]}{${key},\n  ${body}\n}\n` }
}

const LEVELS: Record<string, number> = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4 }

/**
 * The headings of a LaTeX document in reading order: those of a file it \input's or \include's sit where it is read.
 * `words`: how many follow each, those under its subheadings included.
 */
export function texOutline(root: string, read: (file: string) => string | null) {
  const headings: { file: string; line: number; level: number; title: string; words: number }[] = []
  const seen = new Set<string>()
  /** Counts text to the heading it is under; none before the first one. */
  const count = (text: string) => { if (headings.length) headings.at(-1)!.words += countWords(text) }
  const walk = (file: string) => {
    const text = seen.has(file) ? null : read(file)
    if (text == null) return
    seen.add(file)
    const tex = uncomment(text)
    const line = lineOf(tex)
    let counted = 0
    for (const m of tex.matchAll(/\\(part|chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\s*(?=\{)|\\(?:input|include)\s*\{([^}]+)\}/g)) {
      count(tex.slice(counted, m.index))
      counted = m.index + m[0].length
      if (m[2]) walk(inputPath(root, m[2]))
      else {
        const title = braced(tex, counted)
        if (title != null) headings.push({ file, line: line(m.index), level: LEVELS[m[1]], title: title.replace(/\s+/g, ' ').trim(), words: 0 })
      }
    }
    count(tex.slice(counted))
  }
  walk(root)
  const own = headings.map((heading) => heading.words)
  headings.forEach((heading, index) => {
    for (let i = index + 1; i < headings.length && headings[i].level > heading.level; i++) heading.words += own[i]
  })
  return headings
}

/**
 * Overfull lines and LaTeX's warnings in a build log, each in the file whose parenthesis was open where it was
 * written, as the log names that file. Undefined references and citations are left to the editor, which sees them as you type.
 */
export function warningsIn(log: string) {
  const warnings: { file: string; line: number; message: string }[] = []
  // TeX writes "(file" when it starts reading a file and ")" when done; other parentheses mostly come in pairs
  // shortcut: a lone parenthesis in a message shifts the files after it; read the .fls with offsets if that bites
  const open: (string | null)[] = []
  const scanner = /^Overfull \\hbox \(([^)]*) too wide\)[^\n]*?lines? (\d+)|^(?:LaTeX|Package \S+|Class \S+) Warning: ((?:(?!\n\n|Warning:)[\s\S])*?) on input line (\d+)\.|\(([^\s()]+\.\w+)?|\)/gm
  for (const m of log.matchAll(scanner)) {
    if (m[0] === ')') open.pop()
    else if (m[0].startsWith('(')) open.push(m[5] ?? null)
    else {
      const file = open.findLast((name) => name !== null)
      const message = m[1] ? `Overfull line: ${m[1]} too wide, the text runs into the margin` : m[3].replace(/\n\(\S+\)\s*/g, ' ').replace(/\s+/g, ' ').trim()
      if (!file || /^(Reference|Citation) .* undefined$/.test(message)) continue
      const warning = { file, line: Number(m[2] ?? m[4]), message }
      if (!warnings.some((w) => w.file === file && w.line === warning.line && w.message === message)) warnings.push(warning)
    }
  }
  return warnings
}

export type Query = { find: string; replace?: string; matchCase?: boolean; word?: boolean; regexp?: boolean }
/** Where `query` is in `text`: the match with the rest of its line, and what it would become. */
export function findIn(text: string, { find, replace = '', matchCase, word, regexp }: Query) {
  if (!find) return []
  const source = regexp ? find : find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(word ? String.raw`(?<![\p{L}\p{N}_])(?:${source})(?![\p{L}\p{N}_])` : source, matchCase ? 'gmu' : 'gimu')
  const line = lineOf(text)
  return [...text.matchAll(pattern)].filter((m) => m[0]).map((m) => {
    const from = m.index
    const to = from + m[0].length
    const end = text.indexOf('\n', to)
    return {
      from, to, line: line(from), text: m[0],
      // $1 and $& as in the editor's own replace, in a regular expression only
      becomes: regexp ? replace.replace(/\$([$&]|\d)/g, (_, what) => (what === '$' ? '$' : what === '&' ? m[0] : (m[Number(what)] ?? ''))) : replace,
      before: text.slice(text.lastIndexOf('\n', from - 1) + 1, from), after: text.slice(to, end < 0 ? undefined : end),
    }
  })
}

/** LaTeX as others may see it: without comments, which can hold notes to oneself. A % that ends a line stays, since it eats the line break. */
export const stripComments = (tex: string) =>
  tex.replace(
    // left as they are: code shown as it is written, and a % in a link
    /\\begin\{(verbatim|lstlisting|minted|Verbatim)(\*?)\}[\s\S]*?\\end\{\1\2\}|\\(?:verb|lstinline)\*?([^A-Za-z\s*{[]).*?\3|\\(?:url|href|path)\s*\{[^{}]*\}|\\\\|\\%|\\begin\{comment\}[\s\S]*?\\end\{comment\}[ \t]*\n?|(^[ \t]*%.*\n?)|%.*/gm,
    (all, _env, _star, _delimiter, line) => (line || all.startsWith('\\begin{comment}') ? '' : all.startsWith('%') ? '%' : all),
  )
