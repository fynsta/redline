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

/** LaTeX without its comments; the lines stay where they were. */
const uncomment = (tex: string) => tex.replace(/(^|[^\\])%.*$/gm, '$1')
/** Turns an offset into a line number, counted from 1. */
function lineOf(text: string) {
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
function bibField(entry: string, name: string) {
  const m = new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*`, 'i').exec(entry)
  if (!m) return ''
  const at = m.index + m[0].length
  const value = entry[at] === '{' ? braced(entry, at) : entry[at] === '"' ? entry.slice(at + 1, entry.indexOf('"', at + 1)) : /^[^,}\s]+/.exec(entry.slice(at))?.[0]
  return (value ?? '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim()
}

export type TexNames = ReturnType<typeof texNames>

/**
 * What the editor knows about a LaTeX project: where each \label and .bib key is, the commands and environments
 * it defines, and the macros among those that the math preview can expand.
 */
export function texNames(files: { file: string; text: string }[]) {
  const labels: { name: string; file: string; line: number; context: string }[] = []
  const keys: { name: string; file: string; line: number; info: string }[] = []
  const commands = new Set<string>()
  const envs = new Set<string>()
  const macros: Record<string, string> = {}
  for (const { file, text } of files) {
    const line = lineOf(text)
    if (file.endsWith('.bib')) {
      for (const m of text.matchAll(/@(?!comment|string|preamble)\w+\s*\{\s*([^,\s]+)\s*,/gi)) {
        const next = text.indexOf('\n@', m.index)
        const entry = text.slice(m.index, next < 0 ? undefined : next)
        const [author, year, title] = ['author', 'year', 'title'].map((field) => bibField(entry, field))
        keys.push({ name: m[1], file, line: line(m.index), info: author || title ? `${author}${year ? ` (${year})` : ''}. ${title}` : '' })
      }
      continue
    }
    const tex = uncomment(text)
    const lines = text.split('\n')
    for (const m of tex.matchAll(/\\label\{([^}]+)\}/g)) {
      const at = line(m.index)
      labels.push({ name: m[1].trim(), file, line: at, context: lines[at - 1].trim() })
    }
    for (const m of tex.matchAll(/\\((?:re)?newcommand\*?|providecommand\*?|DeclareMathOperator\*?|def)\s*(\{\s*)?\\([A-Za-z]+)\s*\}?\s*(\[\d\])?(\[[^\]]*\])?\s*/g)) {
      commands.add(m[3])
      // a body only where it follows the name: \def\x#1{...} has none the preview could use
      const body = braced(tex, m.index + m[0].length)
      if (body != null) macros['\\' + m[3]] = m[1].startsWith('DeclareMathOperator') ? `\\operatorname{${body}}` : body
    }
    for (const m of tex.matchAll(/\\(?:newenvironment|newtheorem)\*?\{([^}]+)\}/g)) envs.add(m[1].trim())
  }
  return { labels, keys, commands: [...commands], envs: [...envs], macros }
}

const LEVELS: Record<string, number> = { part: 0, chapter: 1, section: 2, subsection: 3, subsubsection: 4 }

/** The headings of a LaTeX document in reading order: those of a file it \input's or \include's sit where it is read. */
export function texOutline(root: string, read: (file: string) => string | null) {
  const headings: { file: string; line: number; level: number; title: string }[] = []
  const seen = new Set<string>()
  // LaTeX looks for an \input file from the folder it runs in: the root's
  const folder = root.includes('/') ? root.slice(0, root.lastIndexOf('/') + 1) : ''
  const walk = (file: string) => {
    const text = seen.has(file) ? null : read(file)
    if (text == null) return
    seen.add(file)
    const tex = uncomment(text)
    const line = lineOf(tex)
    for (const m of tex.matchAll(/\\(part|chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\s*(?=\{)|\\(?:input|include)\s*\{([^}]+)\}/g)) {
      if (m[2]) {
        let next = (folder + m[2].trim().replace(/\.tex$/, '') + '.tex').replace(/(^|\/)\.\//g, '$1')
        // a path out of a folder and back, chapters/../x, as the project lists it
        while (/[^/.][^/]*\/\.\.\//.test(next)) next = next.replace(/[^/.][^/]*\/\.\.\//, '')
        walk(next)
      } else {
        const title = braced(tex, m.index + m[0].length)
        if (title != null) headings.push({ file, line: line(m.index), level: LEVELS[m[1]], title: title.replace(/\s+/g, ' ').trim() })
      }
    }
  }
  walk(root)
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
