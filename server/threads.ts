// Threads: a comment starts a Claude turn; its answer brings a reply, proposed edits and, in a review, new threads.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { enqueue, runClaude, READ_TOOLS, type Run, type Step } from './claude.ts'
import { locate, replaceAt, between } from './text.ts'
import { isNotebook } from './notebook.ts'
import { buildDir, pdfPath, sourceToPdf, tryBuild } from './latex.ts'
import { state, project, build, changed, readText, tree, writeText, abs, anchorHint, type Thread, type Edit } from './store.ts'

const TURNS_PER_SESSION = 40
/** characters remembered on each side of an applied edit */
const ANCHOR = 30
/** corrections shown to the AI: the latest few, none longer than this */
const CORRECTIONS = 5
const MAX_CORRECTION = 2000
const MAX_BUILD_ERRORS = 10

const SYSTEM = `You are the writing partner inside Redline, a local editor in which the user writes Markdown and LaTeX. The user comments on passages; each comment is a thread, and the threads on one file share this conversation. Each message names its thread. Before that it carries notes from Redline for this turn: how your edits reach the file, and where they apply the state of the LaTeX build and edits of yours that were changed. Where a note differs from an earlier turn's, the newer one holds.

You cannot change files. You answer through the structured output:
- reply: your answer in the thread, in the language of the user's comment. It is shown as plain text in a narrow card beside the document, so write no Markdown, lists or headings.
- edits: the changes you propose, each {file, old, new}. "file" is relative to the working directory. "old" is copied verbatim from the file as it is now (read the file first, never quote from memory), long enough to occur only once in the file and no longer than the passage that changes. "new" replaces it; an empty "new" deletes. One edit per separate change. Propose edits when the user asks for a change, not when they ask a question.
- comments: only when asked to review, otherwise an empty list. One entry per point: "quote" is the passage it is about, copied verbatim, at most two sentences; "text" is your comment; "edits" is the change you propose for it, if any.

How to write. The text belongs to the user and should still sound like them after your edit. Before you write, read the paragraphs around the passage and match what you find: the person and tense, the words they use for each thing, how long their sentences run, their spelling and their markup habits. A reader should not be able to tell where their text stops and yours starts.

Change as little as the comment needs. Keep the user's words wherever they already work, and leave the sentences around the change alone unless asked.

When you write new sentences, state the specific claim and stop. Use the plain word. One idea per sentence. Qualify a claim once, where the doubt really is. Do not add sentences that announce what comes next or repeat what was just said. Before you answer, reread each "new" in its place in the paragraph and rewrite it if it stands out.

Replies and review comments are notes in the margin, which the user reads between two sentences of their own work. Answer first, with no praise and without restating the comment. After an edit, say what you changed in a sentence or two, and why only where that is not obvious. Answer a question in one short paragraph: the answer, then the one or two reasons that decide it, in about 80 words unless the user asks for more. Leave out what they did not ask about, however true. Do not close with an offer or a question about what to do next: if a change follows from your answer, name it in a clause, and the user will ask for it if they want it.

Before your first answer, read the project's own writing rules (AGENTS.md, CLAUDE.md and any writing guide they point to) and follow them; where they differ from the above, they win. The user decides whether edits are shown as suggestions or applied at once; write them the same way.`

/** Names this system prompt: a session begun under another one would keep that, so it is not resumed. */
const SYSTEM_ID = createHash('sha1').update(SYSTEM).digest('hex').slice(0, 12)

const NOTEBOOK_NOTE = `This file is a Jupyter notebook. The user reads and edits it as one text, in which each cell begins with a line "# %% [markdown]", "# %% [code]" or "# %% [raw]", followed by the cell's source. Your edits and quotes are matched against that text, not against the file's JSON: copy "old" and "quote" from a cell's source exactly as it reads. Keep an edit inside one cell; only to add, remove, split or join cells, include the marker lines in "old" and "new". Outputs are not part of the text and you cannot run cells: when a change needs a cell run again, say so in your reply.`

// the project's rules may ask for a marker around AI-written text; a suggestion the user accepts by hand needs none.
// Said in each turn's message, as is all that can change: a resumed session keeps the system prompt it started with.
const MODE_NOTE = {
  suggest: `The user reviews each of your edits before it reaches the file. Write "new" as the final text: do not wrap it in a marker for AI-written or unreviewed text (such as \\aidraft{...}), even where the project's rules ask for one.`,
  direct: `Your edits go into the file at once, before the user has seen them. Where the project's rules ask for a marker around AI-written or unreviewed text, use it.`,
}

const EDIT_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: { file: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } },
    required: ['file', 'old', 'new'],
  },
}
const SCHEMA = {
  type: 'object',
  properties: {
    reply: { type: 'string' },
    edits: EDIT_SCHEMA,
    comments: {
      type: 'array',
      items: {
        type: 'object',
        properties: { file: { type: 'string' }, quote: { type: 'string' }, text: { type: 'string' }, edits: EDIT_SCHEMA },
        required: ['file', 'quote', 'text', 'edits'],
      },
    },
  },
  required: ['reply', 'edits', 'comments'],
}

const now = () => new Date().toISOString()
const newId = (prefix: string) => `${prefix}${state.nextId++}`

export function find(threadId: string, editId?: string): { thread: Thread; edit: Edit } {
  const thread = state.threads.find((t) => t.id === threadId)
  if (!thread) throw new Error(`No thread ${threadId}`)
  const edit = thread.edits.find((e) => e.id === editId)
  if (editId && !edit) throw new Error(`No edit ${editId}`)
  return { thread, edit: edit! }
}

function newThread(file: string, quote: string | null, pos: number, author: 'user' | 'ai'): Thread {
  const thread: Thread = { id: newId('T'), file, quote: quote || null, pos, status: 'open', author, messages: [], edits: [], run: null, activity: [] }
  state.threads.push(thread)
  return thread
}

/**
 * Path the AI gave, as a project-relative one. Only a file the editor lists: an edit to git's or the build's
 * configuration, which an instruction planted in a web page or a source could ask for, would run code.
 */
function projectFile(file: string): string {
  const rel = path.relative(project.root, abs(path.isAbsolute(file) ? path.relative(project.root, file) : file))
  if (!tree().includes(rel)) throw new Error(`Not a file of the project's text: ${rel}`)
  return rel
}

export function applyEdit(thread: Thread, edit: Edit) {
  if (edit.status === 'applied') return
  projectFile(edit.file) // also for an edit saved before proposals were checked
  const doc = readText(edit.file)
  const at = locate(doc, edit.old, anchorHint(thread, edit.file, doc))
  if (at < 0) throw new Error('The text this edit replaces has changed or occurs more than once')
  const after = replaceAt(doc, at, edit.old.length, edit.new)
  writeText(edit.file, after)
  edit.status = 'applied'
  edit.at = at
  edit.around = [doc.slice(Math.max(0, at - ANCHOR), at), doc.slice(at + edit.old.length, at + edit.old.length + ANCHOR)]
  // keep the thread attached when the edit rewrote its passage
  if (thread.file === edit.file && thread.quote && locate(after, thread.quote, thread.pos) < 0 && edit.new) {
    thread.quote = edit.new
    thread.pos = at
  }
}

/**
 * A note to put before a turn's message: the AI's edits that were changed after they went in, each beside what stands
 * there now, without those this session was `told` of. Not for the system prompt: a resumed session keeps its first one.
 */
export function corrections(told: string[] = []): { note: string; ids: string[] } {
  const found: { id: string; pair: string }[] = []
  for (const edit of state.threads.flatMap((thread) => thread.edits)) {
    if (edit.status !== 'applied' || !edit.around) continue
    const [before, after] = edit.around
    let now: string | null
    try {
      now = between(readText(edit.file), before, after, edit.at! - before.length)
    } catch {
      continue // the file is gone
    }
    // shortcut: a later AI edit to the same passage counts as a correction too; record who changed it if that misleads
    // null: the surroundings changed too, so there is nothing sure to compare
    if (!now || now === edit.new || Math.max(now.length, edit.new.length) > MAX_CORRECTION) continue
    found.push({ id: edit.id, pair: `<yours>\n${edit.new}\n</yours>\n<now>\n${now}\n</now>` })
  }
  const fresh = found.slice(-CORRECTIONS).filter((correction) => !told.includes(correction.id))
  if (!fresh.length) return { note: '', ids: [] }
  return {
    note: `These edits of yours were changed after they went into the text. Each is shown as you wrote it and as it reads now. Learn from the differences how the user wants the text to read, and write that way from the start. Where only a marker for AI-written text was removed, the user has reviewed the edit: that is no correction, and the project's rules on markers still hold.\n\n${fresh.map((correction) => correction.pair).join('\n\n')}`,
    ids: fresh.map((correction) => correction.id),
  }
}

/**
 * For the system prompt: the LaTeX build, which lies outside the project, and how it went.
 * `whole` is the whole document's PDF when `pdf` holds one chapter; `page` is where the thread's passage is in `pdf`.
 */
export function buildNote(pdf: string | null, log: string | null, whole: string | null, page: number | null): string {
  if (!pdf && !log) return ''
  // shortcut: this is the build as it stood when the turn started; wait for a running build first if stale answers show up
  const went = {
    idle: '',
    ok: 'The latest build succeeded.',
    building: 'A build is running right now: until it ends, these files are those of the build before.',
    failed: `The latest build failed, so the PDF is from an earlier build or incomplete:\n${build.errors.slice(0, MAX_BUILD_ERRORS).map((e) => `- ${e.file}:${e.line}: ${e.message}`).join('\n')}`,
  }[build.status]
  return (
    '\n\n' +
    [
      'The project is LaTeX, and Redline rebuilds it after every change to a file. You can read the build, which lies outside the project:',
      pdf && `- ${pdf}: the PDF. Read it with a "pages" range when the question is about what the reader sees: layout, length, a figure or a table.`,
      log && `- ${log}: the LaTeX log. Search it for warnings (overfull boxes, undefined references and citations) rather than reading it whole.`,
      went,
      whole && `This build holds only ${build.chapter}. The whole document as it was last built, which may be before the latest changes: ${whole}`,
      page && `The passage of this thread is on page ${page} of the PDF.`,
      'The build is of the files as they are now: an edit of yours is in it only once it has been applied. Bring up a build error or warning only where it bears on the thread.',
    ].filter(Boolean).join('\n')
  )
}

/** What buildNote says for a thread, and the build's folders for the AI to be let into. */
async function buildAccess(thread: Thread): Promise<{ note: string; dirs: string[] }> {
  const shown = /\.(tex|bib|sty|cls)$/i.test(thread.file) ? pdfPath() : null
  const existing = (file: string | null) => (file && fs.existsSync(file) ? file : null)
  const pdf = existing(shown)
  const log = existing(shown && shown.replace(/\.pdf$/, '.log'))
  const whole = existing(build.chapter && shown && path.join(buildDir(), path.basename(shown)))
  let page: number | null = null
  if (pdf && thread.quote) {
    try {
      const doc = readText(thread.file)
      page = (await sourceToPdf(thread.file, doc.slice(0, anchorHint(thread, thread.file, doc)).split('\n').length))?.page ?? null
    } catch { /* file gone: no page */ }
  }
  return { note: buildNote(pdf, log, whole, page), dirs: [...new Set([pdf, log, whole].filter((file) => file !== null).map((file) => path.dirname(file)))] }
}

export function revertEdit(edit: Edit) {
  if (edit.status !== 'applied') return
  const doc = readText(edit.file)
  const at = doc.slice(edit.at!, edit.at! + edit.new.length) === edit.new ? edit.at! : locate(doc, edit.new, edit.at)
  if (at < 0) throw new Error('The text has changed since this edit; revert it by hand or from the history')
  writeText(edit.file, replaceAt(doc, at, edit.new.length, edit.old))
  edit.status = 'proposed'
  delete edit.at
}

/** After the user's word on its edits: a thread with an edit waiting is open; with none, done, unless an answer is still due. */
function settle(thread: Thread) {
  if (thread.edits.some((edit) => edit.status === 'proposed')) thread.status = 'open'
  else if (!thread.run && !thread.asked) thread.status = 'resolved'
}

/** The user's word on one edit. */
export function decide(thread: Thread, edit: Edit, action: 'accept' | 'revert' | 'reject' | 'reopen') {
  if (action === 'accept') applyEdit(thread, edit)
  else if (action === 'revert') revertEdit(edit)
  else if (action === 'reject') edit.status = 'rejected'
  else if (action === 'reopen') edit.status = 'proposed'
  else throw new Error(`No action ${action}`)
  settle(thread)
}

/** One action on many threads. 'accept' applies every waiting edit; `failed` are those that no longer fit their text. */
export function bulk(ids: string[], action: 'accept' | 'resolve' | 'reopen' | 'delete'): { failed: string[] } {
  const failed: string[] = []
  try {
    for (const { thread } of ids.map((id) => find(id))) {
      if (action === 'accept') {
        for (const edit of thread.edits.filter((e) => e.status === 'proposed')) {
          try { applyEdit(thread, edit) } catch { failed.push(edit.id) }
        }
        settle(thread)
      } else if (action === 'delete') {
        // its answer would otherwise still arrive, and a review's would open new threads
        halt(thread)
        state.threads.splice(state.threads.indexOf(thread), 1)
      } else if (action === 'resolve') thread.status = 'resolved'
      else if (action === 'reopen') thread.status = 'open'
      else throw new Error(`No action ${action}`)
    }
  } finally {
    changed()
  }
  return { failed }
}

/** `hold`: leave the edits as proposals even where they would be applied at once. */
function addEdits(thread: Thread, edits: { file: string; old: string; new: string }[], hold: boolean) {
  for (const proposed of edits) {
    if (!proposed.old || proposed.old === proposed.new) continue
    let edit: Edit
    try {
      edit = { id: newId('E'), file: projectFile(proposed.file), old: proposed.old, new: proposed.new, status: 'proposed', turn: thread.messages.length - 1 }
    } catch {
      continue
    }
    thread.edits.push(edit)
    if (state.settings.mode === 'direct' && !hold) {
      try { applyEdit(thread, edit) } catch { /* stays proposed and shows as stale */ }
    }
  }
}

/** Adds a step to what the thread shows the AI doing; a plain `label` for Redline's own. */
const step = (thread: Thread, done: Step | string) => { thread.activity.push(typeof done === 'string' ? { label: done } : done); changed(false) }

/**
 * For a test build: each LaTeX file the answer's edits change, as it would read with them.
 * An edit that does not fit its file is left out, as it could not be accepted either.
 */
export function edited(thread: Thread, output: any): Map<string, string> {
  const files = new Map<string, string>()
  for (const edit of [...(output.edits ?? []), ...(output.comments ?? []).flatMap((comment: any) => comment.edits ?? [])]) {
    try {
      const file = projectFile(edit.file)
      if (!/\.(tex|sty|cls)$/i.test(file)) continue
      const doc = files.get(file) ?? readText(file)
      const at = edit.old ? locate(doc, edit.old, anchorHint(thread, file, doc)) : -1
      if (at >= 0) files.set(file, replaceAt(doc, at, edit.old.length, edit.new))
    } catch { /* outside the project or gone: addEdits drops it too */ }
  }
  return files
}

/** The errors a test build has with the answer's edits and the document does not have without them; '' when it builds or cannot tell. */
async function breaks(thread: Thread, output: any): Promise<string> {
  const files = edited(thread, output)
  if (!files.size) return ''
  step(thread, 'Test-building the edits')
  const errors = await tryBuild(files, thread.id)
  if (!errors) step(thread, 'Could not test-build the edits')
  const known = new Set(build.errors.map((e) => `${e.file}: ${e.message}`))
  return (errors ?? [])
    .filter((e) => !known.has(`${e.file}: ${e.message}`))
    .slice(0, MAX_BUILD_ERRORS)
    .map((e) => `- ${e.file}:${e.line}: ${e.message}\n  ${(files.get(e.file)?.split('\n')[e.line - 1] ?? '').trim().slice(0, 200)}`)
    .join('\n')
}

/** `broken`: what a test build still has against the edits; they are then shown with that warning and not applied at once. */
function ingest(thread: Thread, output: any, broken: string) {
  const warning = broken ? `With these edits a test build of the document fails:\n${broken}` : undefined
  thread.messages.push({ role: 'ai', text: output.reply, at: now(), steps: thread.activity, warning })
  thread.activity = []
  delete thread.asked
  addEdits(thread, output.edits ?? [], !!broken)
  for (const comment of output.comments ?? []) {
    let file: string
    try { file = projectFile(comment.file || thread.file) } catch { continue }
    let pos = 0
    try { pos = Math.max(0, locate(readText(file), comment.quote, thread.pos)) } catch { /* file missing: unanchored */ }
    const raised = newThread(file, comment.quote, pos, 'ai')
    raised.messages.push({ role: 'ai', text: comment.text, at: now() })
    addEdits(raised, comment.edits ?? [], !!broken)
  }
}

/** The turn each working thread is in, to stop it by. */
const turns = new Map<string, AbortController>()
/** The CLI run each working thread has going, to steer it by. */
const runs = new Map<string, Run>()

function halt(thread: Thread) {
  turns.get(thread.id)?.abort()
  turns.delete(thread.id)
}

/** Ends a thread's turn, running or waiting, without an answer. */
export function stop(threadId: string) {
  const { thread } = find(threadId)
  halt(thread)
  thread.run = null
  thread.activity = []
  changed()
}

/** Sends again the turn that failed, was stopped, or was cut off when Redline quit. */
export function retry(threadId: string) {
  const { thread } = find(threadId)
  if (thread.run) throw new Error('This thread is still working')
  if (!thread.asked) throw new Error('Nothing to retry')
  thread.status = 'open'
  startTurn(thread, thread.asked)
}

function startTurn(thread: Thread, prompt: string) {
  const turn = new AbortController()
  turns.set(thread.id, turn)
  thread.run = 'queued'
  thread.activity = []
  thread.asked = prompt
  delete thread.error
  changed()
  const job = async () => {
    // shortcut: a stopped turn keeps its place in the queue and counts as waiting until its slot comes; take it out of the queue if that count misleads
    if (turn.signal.aborted) return
    let session = state.sessions[thread.file]
    if (!session || session.turns >= TURNS_PER_SESSION || session.system !== SYSTEM_ID) session = state.sessions[thread.file] = { id: randomUUID(), turns: 0, system: SYSTEM_ID }
    try {
      const repo = project.superproject ?? (project.gitRoot !== project.root ? project.gitRoot : null)
      const built = await buildAccess(thread)
      const fresh = corrections(session.told)
      const notes = [fresh.note, built.note, isNotebook(thread.file) ? NOTEBOOK_NOTE : '', MODE_NOTE[state.settings.mode]].map((note) => note.trim()).filter(Boolean)
      const ask = async (prompt: string) => {
        const run = runClaude({
          cwd: project.root,
          addDirs: [...(repo ? [repo] : []), ...built.dirs],
          prompt,
          system: SYSTEM,
          schema: SCHEMA,
          tools: READ_TOOLS,
          model: state.settings.model,
          effort: state.settings.effort,
          sessionId: session.id,
          resume: session.turns > 0,
          onActivity: (done) => step(thread, done),
          signal: turn.signal,
        })
        runs.set(thread.id, run)
        try {
          const output = await run
          session.turns++
          return output
        } finally {
          runs.delete(thread.id)
        }
      }
      // asked, not prompt: it holds what the user added while the turn waited for a slot
      let output = await ask(`${notes.join('\n\n')}\n\n${thread.asked}`)
      session.told = [...(session.told ?? []), ...fresh.ids]
      // one chance to mend edits that break the build, before the user sees them
      let broken = await breaks(thread, output)
      if (broken) {
        step(thread, 'The test build fails: asking for edits that build')
        output = await ask(`Redline test-built the document with your edits in place. The build fails with errors it does not have without them:\n${broken}\n\nLine numbers count in the file as it reads with your edits. Answer again in full: the same reply and comments, with edits that build.`)
        broken = await breaks(thread, output)
      }
      // stopped during a test build, which runs to its end
      turn.signal.throwIfAborted()
      ingest(thread, output, broken)
    } catch (error: any) {
      // a failed or stopped run may leave the session unusable: the next turn starts a fresh one
      delete state.sessions[thread.file]
      // stopped: the thread has moved on, perhaps into its next turn
      if (turn.signal.aborted) return
      thread.error = error.message
    }
    turns.delete(thread.id)
    thread.run = null
    changed()
  }
  // the slot is freed after the job's own last update
  enqueue(thread.file, job, () => { if (!turn.signal.aborted) { thread.run = 'running'; changed(false) } }).finally(() => changed(false))
}

const passage = (thread: Thread) => (thread.quote ? `, on this passage:\n<passage>\n${thread.quote}\n</passage>` : ' (the whole file)')

export function comment(file: string, quote: string | null, pos: number, text: string): Thread {
  readText(file)
  const thread = newThread(file, quote, pos, 'user')
  thread.messages.push({ role: 'user', text, at: now() })
  startTurn(thread, `Thread ${thread.id} on ${file}${passage(thread)}\n\nThe user writes:\n${text}`)
  return thread
}

/** A message for the turn that is working or waiting: it reads it at its next step. */
function steer(thread: Thread, text: string) {
  const added = `The user adds, while you work on thread ${thread.id}:\n${text}`
  // waiting: the turn starts with it; working: the run reads it now. Either way a retry sends it again.
  if (thread.run === 'running' && !runs.get(thread.id)?.steer(added)) throw new Error('The AI is finishing its answer: send this as a reply once it is done')
  thread.asked += `\n\n${added}`
  thread.messages.push({ role: 'user', text, at: now() })
  changed()
}

export function reply(threadId: string, text: string) {
  const { thread } = find(threadId)
  if (thread.run) return steer(thread, text)
  thread.status = 'open'
  thread.messages.push({ role: 'user', text, at: now() })
  const history = thread.author === 'ai' && thread.messages.length === 2 ? `\nYou raised this point in a review: ${thread.messages[0].text}` : ''
  const edits = thread.edits.map((e) => `- ${e.status === 'applied' ? 'accepted' : e.status}: "${e.old}" → "${e.new}"`).join('\n')
  startTurn(thread, `Thread ${thread.id} on ${thread.file}${passage(thread)}${history}${edits ? `\nYour edits so far in this thread:\n${edits}` : ''}\n\nThe user writes:\n${text}`)
}

/** Reviews what `changes`, the file's diff against the last commit, changed in `file`. */
export function review(file: string, instruction: string, changes: string): Thread {
  readText(file)
  if (!changes.trim()) throw new Error(`No changes in ${file} since the last commit`)
  const thread = newThread(file, null, 0, 'user')
  thread.messages.push({ role: 'user', text: `Review changes: ${instruction || 'what would most improve them?'}`, at: now() })
  startTurn(
    thread,
    `Thread ${thread.id}: review ${file}, only what the user changed in it since the last commit, shown here as a diff (lines starting with "-" were removed, with "+" added; long diffs are cut off where marked):\n<diff>\n${changes}</diff>\nComment on the changed text as it reads now, and quote it from the file, not from the diff.\n\n${instruction || 'Point out what would most improve the changed text.'}\n\nReturn each point as an entry in "comments", with the change you propose for it. "reply" is a one-line summary; leave the top-level "edits" empty.`,
  )
  return thread
}
