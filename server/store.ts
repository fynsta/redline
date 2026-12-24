// The open project: its files, its threads in .redline/state.json, and what the browser is told.
import fs from 'node:fs'
import path from 'node:path'
import { locate } from './text.ts'
import { load, type Step } from './claude.ts'
import { isNotebook, parse, serialize, toText, fromText } from './notebook.ts'

export type Edit = {
  id: string
  file: string
  old: string
  new: string
  status: 'proposed' | 'applied' | 'rejected'
  /** offset where an applied edit landed */
  at?: number
  /** the text just before and after an applied edit: tells later what the user made of it */
  around?: [string, string]
  /** index of the message that proposed it; missing on edits saved before this was recorded */
  turn?: number
}
export type Thread = {
  id: string
  file: string
  /** anchored passage, null for the whole file */
  quote: string | null
  pos: number
  status: 'open' | 'resolved'
  author: 'user' | 'ai'
  /** `steps`: what the AI did to get to this answer */
  messages: { role: 'user' | 'ai'; text: string; at: string; steps?: Step[]; warning?: string }[]
  edits: Edit[]
  run: null | 'queued' | 'running'
  /** steps of the turn that is running or that failed */
  activity: Step[]
  error?: string
  /** what the AI was sent in a turn that has no answer yet: it is running, failed or was stopped */
  asked?: string
}
export type Settings = {
  mode: 'suggest' | 'direct'
  model: string
  effort: string
  bumpParentPointer: boolean
  /** compile the LaTeX preamble once and reuse it */
  precompilePreamble: boolean
  /** preview only the \include'd chapter opened last, not the whole document */
  chapterOnly: boolean
  /** root .tex relative to the project, empty to detect */
  texRoot: string
  /** how many words a chapter should get, by `file` and title with a line break between; a renamed heading loses its own */
  goals: Record<string, number>
}
type State = { settings: Settings; threads: Thread[]; sessions: Record<string, { id: string; turns: number; /** edits whose correction this session was told of */ told?: string[]; /** the system prompt it began under */ system?: string }>; nextId: number; /** the day's first word count, to tell what was written since */ day?: { date: string; root: string; words: number } }

export const EDITABLE = /\.(tex|md|markdown|bib|txt|sty|cls|ipynb)$/i

export const project = { root: '', gitRoot: null as string | null, superproject: null as string | null }
export let state: State = {
  settings: { mode: 'suggest', model: 'opus', effort: 'medium', bumpParentPointer: true, precompilePreamble: true, chapterOnly: true, texRoot: '', goals: {} },
  threads: [],
  sessions: {},
  nextId: 1,
}
/** Work outside threads (commit message, merge), shown while it runs. */
export const jobs: { id: number; label: string; activity: Step[] }[] = []
export const build = {
  status: 'idle' as 'idle' | 'building' | 'ok' | 'failed',
  errors: [] as { file: string; line: number; message: string }[],
  /** overfull lines and LaTeX's warnings from the last build's log */
  warnings: [] as { file: string; line: number; message: string }[],
  hasPdf: false,
  version: 0,
  /** the one chapter the PDF holds, null for the whole document */
  chapter: null as string | null,
  /** whether the root \include's chapters a build can be narrowed to */
  canChapter: false,
}
export const merge = { question: null as string | null, sessionId: null as string | null }

const stateFile = () => path.join(project.root, '.redline', 'state.json')
const listeners = new Set<() => void>()
export const onChange = (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) }

export function openProject(root: string) {
  project.root = root
  if (fs.existsSync(stateFile())) {
    const saved = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    state = { ...state, ...saved, settings: { ...state.settings, ...saved.settings } }
    for (const thread of state.threads) thread.run = null
  }
}

/** Saves and tells the browser. `persist: false` for changes not worth a write (activity lines). */
export function changed(persist = true) {
  if (persist) {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true })
    fs.writeFileSync(stateFile(), JSON.stringify(state, null, 1))
  }
  for (const listener of listeners) listener()
}

/** Absolute path of a project file; throws on a path that leaves the project. */
export function abs(rel: string): string {
  const full = path.resolve(project.root, rel)
  if (full !== project.root && !full.startsWith(project.root + path.sep)) throw new Error(`Outside the project: ${rel}`)
  return full
}
/** A file's text as the editor and the AI's edits see it; of a notebook, its cells' sources (see notebook.ts). */
export function readText(rel: string) {
  const raw = fs.readFileSync(abs(rel), 'utf8')
  return isNotebook(rel) ? toText(parse(raw)) : raw
}
/** Code cells with outputs that a save removed from a notebook, kept while Redline runs: an undone delete or a pasted cell gets them back. */
const attic = new Map<string, any[]>()
export function writeText(rel: string, text: string) {
  if (!isNotebook(rel)) return fs.writeFileSync(abs(rel), text)
  if (!attic.has(rel)) attic.set(rel, [])
  fs.writeFileSync(abs(rel), serialize(fromText(text, parse(fs.readFileSync(abs(rel), 'utf8')), attic.get(rel))))
}

/** Computes something from a file once, and again only when the file has changed. */
export function perFile<T>(compute: (file: string) => T) {
  const done = new Map<string, { stamp: string; value: T }>()
  return (file: string) => {
    const { mtimeMs, size } = fs.statSync(abs(file))
    const stamp = `${abs(file)} ${mtimeMs} ${size}`
    let entry = done.get(file)
    if (entry?.stamp !== stamp) done.set(file, (entry = { stamp, value: compute(file) }))
    return entry.value
  }
}

/** The project's files whose names match, the ones the editor opens unless told otherwise. */
export function tree(dir = '', names = EDITABLE): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(abs(dir || '.'), { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const rel = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...tree(rel, names))
    else if (names.test(entry.name)) files.push(rel)
  }
  return files.sort()
}

export function anchorHint(thread: Thread, file: string, doc: string): number | undefined {
  if (thread.file !== file) return undefined
  if (!thread.quote) return undefined
  const at = locate(doc, thread.quote, thread.pos)
  return at < 0 ? thread.pos : at
}

export function publicState() {
  const docs = new Map<string, string | null>()
  const doc = (file: string) => {
    if (!docs.has(file)) {
      try { docs.set(file, readText(file)) } catch { docs.set(file, null) }
    }
    return docs.get(file)!
  }
  const threads = state.threads.map((thread) => ({
    ...thread,
    // only whether it can be retried: the text is the server's
    asked: !!thread.asked,
    edits: thread.edits.map((edit) => {
      const text = doc(edit.file)
      const stale = edit.status === 'proposed' && (text === null || locate(text, edit.old, anchorHint(thread, edit.file, text)) < 0)
      return { ...edit, stale }
    }),
  }))
  return {
    project: { name: path.basename(project.root), git: !!project.gitRoot, superproject: project.superproject && path.basename(project.superproject) },
    settings: state.settings,
    threads,
    jobs,
    load: load(),
    build,
    merge: { question: merge.question },
  }
}

let nextJob = 1
export async function withJob<T>(label: string, work: (onActivity: (step: Step) => void) => Promise<T>): Promise<T> {
  const job = { id: nextJob++, label, activity: [] as Step[] }
  jobs.push(job)
  changed(false)
  try {
    return await work((step) => { job.activity.push(step); changed(false) })
  } finally {
    jobs.splice(jobs.indexOf(job), 1)
    changed(false)
  }
}
