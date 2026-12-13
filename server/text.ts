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

export type DiffPart = { kind: 'same' | 'add' | 'del' | 'hunk' | 'file'; text: string }

const WORD_DIFF: Record<string, DiffPart['kind']> = { ' ': 'same', '~': 'same', '+': 'add', '-': 'del' }

/** The parts of a `git diff --no-prefix --word-diff=porcelain`. Each file opens with its name and each hunk with the line it starts at; '~' ends a line. */
export function parseWordDiff(diff: string): DiffPart[] {
  const parts: DiffPart[] = []
  let file: DiffPart | undefined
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
      parts.push({ kind: 'hunk', text: `Line ${Math.max(1, Number(hunk[1]))}` })
    } else if (line.startsWith('rename from ')) parts.push({ kind: 'hunk', text: `Renamed from ${line.slice(12)}` })
    else if (line.startsWith('rename to ') && file) file.text = line.slice(10)
    else if (line.startsWith('Binary files ')) parts.push({ kind: 'same', text: 'Binary file changed\n' })
    else if (inHunk && kind) parts.push({ kind, text: line === '~' ? '\n' : line.slice(1) })
  }
  return parts
}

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
