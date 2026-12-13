import { render } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { marked } from 'marked'
import { createEditor, type Mark, type Selection } from './editor.ts'
import { createPdfPane } from './pdf.ts'
import { locate, commonEnds } from '../server/text.ts'
import { api, onEnter, setFlush, type Act } from './api.ts'
import { Modal, type ModalState } from './modals.tsx'
import { ThreadCard } from './thread.tsx'

const SAVE_DELAY_MS = 300

const EMPTY = {
  project: { name: '', git: false, superproject: null },
  settings: { mode: 'suggest', model: '', effort: '', bumpParentPointer: false, texRoot: '' },
  threads: [],
  jobs: [],
  load: { running: 0, queued: 0 },
  build: { status: 'idle', errors: [], hasPdf: false, version: 0 },
  merge: { question: null },
}

const isTex = (file: string) => /\.(tex|bib|sty|cls)$/i.test(file)

function marksFor(threads: any[], file: string, doc: string, active: string | null): Mark[] {
  const marks: Mark[] = []
  for (const thread of threads) {
    if (thread.status === 'resolved' && thread.id !== active) continue
    const anchor = thread.file === file && thread.quote ? locate(doc, thread.quote, thread.pos) : -1
    if (anchor >= 0) marks.push({ from: anchor, to: anchor + thread.quote.length, cls: thread.id === active ? 'rl-anchor rl-active' : 'rl-anchor', thread: thread.id })
    const hint = thread.file === file && thread.quote ? (anchor >= 0 ? anchor : thread.pos) : undefined
    for (const edit of thread.edits) {
      if (edit.file !== file) continue
      if (edit.status === 'proposed') {
        const at = locate(doc, edit.old, hint)
        if (at < 0) continue
        const { prefix, suffix } = commonEnds(edit.old, edit.new)
        marks.push({ from: at + prefix, to: at + edit.old.length - suffix, cls: 'rl-del', thread: thread.id, insert: edit.new.slice(prefix, edit.new.length - suffix) })
      } else if (edit.status === 'applied' && edit.new && doc.slice(edit.at, edit.at + edit.new.length) === edit.new) {
        marks.push({ from: edit.at, to: edit.at + edit.new.length, cls: 'rl-applied', thread: thread.id })
      }
    }
  }
  return marks
}

function App() {
  const [server, setServer] = useState<any>(EMPTY)
  const [files, setFiles] = useState<string[]>([])
  const [file, setFile] = useState('')
  const [docVersion, setDocVersion] = useState(0)
  const [selection, setSelection] = useState<Selection>({ from: 0, to: 0, text: '' })
  const [active, setActive] = useState<string | null>(null)
  const [modal, setModal] = useState<ModalState>(null)
  const [gitStatus, setGitStatus] = useState<any>(null)
  const [toast, setToast] = useState<{ text: string; error: boolean } | null>(null)
  const [showResolved, setShowResolved] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState('')

  const editorHost = useRef<HTMLDivElement>(null)
  const pdfHost = useRef<HTMLDivElement>(null)
  const editor = useRef<ReturnType<typeof createEditor>>(undefined)
  const pdf = useRef<ReturnType<typeof createPdfPane>>(undefined)
  const current = useRef('')
  const dirty = useRef(false)
  const saveTimer = useRef<number>(undefined)

  const say = (text: string, error = false) => {
    setToast({ text, error })
    setTimeout(() => setToast((shown) => (shown?.text === text ? null : shown)), error ? 12000 : 7000)
  }
  /** Runs a server action, showing its failure instead of throwing. */
  const act: Act = async (work) => {
    try {
      return await work()
    } catch (error: any) {
      say(error.message, true)
    }
  }
  const refreshGit = () => api('GET', '/api/git/status').then(setGitStatus, () => {})

  const save = async () => {
    clearTimeout(saveTimer.current)
    if (!dirty.current) return
    dirty.current = false
    await api('PUT', '/api/file', { path: current.current, text: editor.current!.text() })
  }

  const openFile = async (path: string, then?: (e: ReturnType<typeof createEditor>) => void) => {
    if (path !== current.current) {
      await save()
      const { text } = await api('GET', `/api/file?path=${encodeURIComponent(path)}`)
      current.current = path
      editor.current!.open(path, text)
      setFile(path)
      setDocVersion((v) => v + 1)
      location.hash = encodeURIComponent(path)
      // the preview follows the chapter in view
      api('POST', '/api/focus', { file: path }).catch(() => {})
    }
    then?.(editor.current!)
  }
  /** Scrolls the PDF to a line of the open file; `quiet` when the line may not be in the PDF. */
  const showInPdf = (line: number, quiet = false) =>
    act(async () => {
      const spot = await api('POST', '/api/source-to-pdf', { file: current.current, line })
      if (spot?.page) pdf.current!.goto(spot.page, spot.y)
      else if (!quiet) say('No PDF position for this line')
    })
  /** Takes the open file's content from disk, unless there is unsaved typing. */
  const reload = async (path: string) => {
    // shortcut: unsaved typing wins over a change on disk in the same 0.7 s; merge them if that ever bites
    if (path !== current.current || dirty.current) return
    const { text } = await api('GET', `/api/file?path=${encodeURIComponent(path)}`)
    if (path !== current.current || dirty.current) return
    editor.current!.sync(text)
    setDocVersion((v) => v + 1)
  }

  useEffect(() => {
    setFlush(save)
    pdf.current = createPdfPane(pdfHost.current!, (page, x, y) =>
      act(async () => {
        const source = await api('POST', '/api/pdf-to-source', { page, x, y })
        if (source?.file) await openFile(source.file, (e) => e.revealLine(source.line))
      }),
    )
    editor.current = createEditor(editorHost.current!, {
      edit: () => {
        dirty.current = true
        setDocVersion((v) => v + 1)
        clearTimeout(saveTimer.current)
        saveTimer.current = window.setTimeout(() => act(save), SAVE_DELAY_MS)
      },
      select: setSelection,
      thread: setActive,
      toPdf: (line) => showInPdf(line),
    })

    const events = new EventSource('/api/events')
    // a restarted server has forgotten which chapter is in view
    events.addEventListener('open', () => current.current && api('POST', '/api/focus', { file: current.current }).catch(() => {}))
    events.addEventListener('state', (event) => setServer(JSON.parse((event as MessageEvent).data)))
    let gitTimer: number
    events.addEventListener('file', (event) => {
      const { path } = JSON.parse((event as MessageEvent).data)
      clearTimeout(gitTimer)
      gitTimer = window.setTimeout(refreshGit, 500)
      api('GET', '/api/tree').then(setFiles)
      reload(path)
    })

    refreshGit()
    api('GET', '/api/tree').then(async (tree: string[]) => {
      setFiles(tree)
      const wanted = decodeURIComponent(location.hash.slice(1))
      const { root } = await api('GET', '/api/tex-root')
      const first = tree.includes(wanted) ? wanted : (root ?? tree[0])
      if (first) openFile(first)
    })
    return () => events.close()
  }, [])

  const doc = useMemo(() => editor.current?.text() ?? '', [docVersion, file])
  const threads: any[] = server.threads

  useEffect(() => {
    editor.current?.setMarks(marksFor(threads, file, doc, active))
  }, [server, file, doc, active])

  const buildVersion = server.build.version
  const shownChapter = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    if (!server.build.hasPdf) return
    // a PDF with other pages than the last one: scroll it to where the cursor is
    const otherPages = shownChapter.current !== server.build.chapter
    shownChapter.current = server.build.chapter
    pdf.current!.load(`/api/pdf?v=${buildVersion}`).then(
      () => { if (otherPages && editor.current) showInPdf(editor.current.cursorLine(), true) },
      (error) => say(`PDF: ${error.message}`, true),
    )
  }, [buildVersion, server.build.hasPdf])

  useEffect(() => { refreshGit() }, [server.merge.question])

  const showPdf = isTex(file)
  const visible = threads
    .filter((t) => showResolved || t.status === 'open')
    .map((t) => ({ ...t, at: t.file === file && t.quote ? locate(doc, t.quote, t.pos) : -1 }))
    .sort((a, b) => Number(b.file === file) - Number(a.file === file) || a.file.localeCompare(b.file) || a.at - b.at)
  const openCount = threads.filter((t) => t.status === 'open').length
  const working = server.load.running + server.load.queued + server.jobs.length

  const focusThread = (thread: any) => {
    setActive(thread.id)
    openFile(thread.file, (e) => {
      const at = thread.quote ? locate(e.text(), thread.quote, thread.pos) : -1
      if (at >= 0) e.reveal(at)
    })
  }
  /** Accepts an edit and selects what it changed in the editor, to be changed further there. */
  const changeEdit = (thread: any, edit: any) =>
    act(async () => {
      setActive(thread.id)
      const { at } = await api('POST', '/api/edit', { thread: thread.id, edit: edit.id, action: 'accept' })
      await openFile(edit.file)
      await reload(edit.file)
      const { prefix, suffix } = commonEnds(edit.old, edit.new)
      editor.current!.reveal(at + prefix, at + edit.new.length - suffix)
    })
  const scope = selection.text.trim() ? { quote: selection.text, pos: selection.from } : { quote: null, pos: 0 }
  const sendComment = () =>
    act(async () => {
      if (!draft.trim() || !file) return
      const id = await api('POST', '/api/comment', { file, ...scope, text: draft })
      setDraft('')
      setActive(id)
    })
  const pull = async () => {
    setBusy('pull')
    const result = await act(() => api('POST', '/api/git/pull'))
    if (result) say(result.note)
    setBusy('')
    refreshGit()
  }
  const land = async () => {
    const status = await act(() => api('GET', '/api/git/status'))
    if (!status) return
    setGitStatus(status)
    if (!status.files.length && !status.ahead) return say('Nothing to land')
    setModal({ kind: 'land', status })
  }

  return (
    <div class={`rl-app ${showPdf || /\.(md|markdown)$/i.test(file) ? '' : 'rl-nopreview'}`}>
      <header class="rl-top">
        <h1>Redline</h1>
        <span class="rl-project">{server.project.name}</span>
        <button onClick={() => setModal({ kind: 'review', file, ...scope })} disabled={!file}>Review{scope.quote ? ' selection' : ' file'}</button>
        <span class="rl-grow" />
        {working > 0 && (
          <span class="rl-chip rl-working" title={server.jobs.map((j: any) => `${j.label}: ${j.activity.at(-1) ?? 'starting'}`).join('\n')}>
            <i class="rl-spin" /> {server.jobs[0] ? `${server.jobs[0].label}${server.jobs[0].activity.at(-1) ? ` · ${server.jobs[0].activity.at(-1)}` : ''}` : `${server.load.running} running${server.load.queued ? ` · ${server.load.queued} queued` : ''}`}
          </span>
        )}
        {showPdf && server.build.status !== 'idle' && (
          <button class={`rl-chip rl-build-${server.build.status}`} onClick={() => server.build.errors.length && setModal({ kind: 'errors' })}>
            {server.build.status === 'building' ? 'Building PDF…' : server.build.status === 'ok' ? 'PDF up to date' : `PDF failed · ${server.build.errors.length} errors`}
          </button>
        )}
        {server.project.git && (
          <>
            <button onClick={() => setModal({ kind: 'history', file })} disabled={!file}>History</button>
            <button onClick={() => setModal({ kind: 'diff' })}>Changes{gitStatus?.files.length ? ` (${gitStatus.files.length})` : ''}</button>
            {gitStatus?.merging && <button class="rl-danger" onClick={() => act(() => api('POST', '/api/git/abort')).then(refreshGit)}>Abort merge</button>}
            <button onClick={pull} disabled={!!busy}>{busy === 'pull' ? 'Pulling…' : `Pull${gitStatus?.behind ? ` (${gitStatus.behind})` : ''}`}</button>
            <button class="rl-primary" onClick={land} disabled={!!busy}>Land</button>
          </>
        )}
        <button onClick={() => setModal({ kind: 'settings' })}>Settings</button>
      </header>

      <nav class="rl-tree">
        {files.map((path) => {
          const count = threads.filter((t) => t.file === path && t.status === 'open').length
          const slash = path.lastIndexOf('/') + 1
          return (
            <button class={path === file ? 'on' : ''} onClick={() => act(() => openFile(path))} title={path}>
              <span class="rl-dir">{path.slice(0, slash)}</span>{path.slice(slash)}
              {count > 0 && <b>{count}</b>}
            </button>
          )
        })}
      </nav>

      <main class="rl-editor">
        <div class="rl-filebar">
          <span>{file}</span>
          <span class="rl-grow" />
          {showPdf && server.build.canChapter && (
            <button
              onClick={() => act(() => api('PUT', '/api/settings', { chapterOnly: !server.settings.chapterOnly }))}
              title="Chapter only builds faster: the PDF holds the chapter you opened last, without the bibliography. Page numbers and references come from the last whole build, and a new citation resolves only there."
            >
              PDF: {server.settings.chapterOnly ? 'chapter only' : 'whole document'}
            </button>
          )}
          {showPdf && <button onClick={() => editor.current && showInPdf(editor.current.cursorLine())} title="Show the cursor's line in the PDF (Cmd+J). Double-click the PDF to jump back.">Show in PDF</button>}
        </div>
        <div class="rl-cm" ref={editorHost} />
      </main>

      <section class="rl-preview">
        <div class="rl-pdf" ref={pdfHost} hidden={!showPdf} />
        {!showPdf && /\.(md|markdown)$/i.test(file) && (
          // sandboxed: scripts in a previewed file do not run
          <iframe sandbox="" srcdoc={`<style>body{font:16px/1.6 Georgia,serif;max-width:42em;margin:2em auto;padding:0 1.5em;color:#000323}code,pre{font:13px ui-monospace,monospace;background:#f2f5f9}pre{padding:1em;overflow:auto}img{max-width:100%}</style>${marked.parse(doc)}`} />
        )}
        {showPdf && !server.build.hasPdf && <p class="rl-empty">{server.build.status === 'failed' ? 'The PDF did not build. Open the errors in the top bar.' : 'Building the PDF…'}</p>}
      </section>

      <aside class="rl-threads">
        <div class="rl-composer">
          <div class="rl-scope">{scope.quote ? <>On <q>{scope.quote.slice(0, 90)}{scope.quote.length > 90 ? '…' : ''}</q></> : `On ${file || 'no file'}`}</div>
          <textarea
            placeholder="Comment to start a thread with the AI"
            value={draft}
            onInput={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={onEnter(sendComment)}
          />
          <div class="rl-row">
            <label><input type="checkbox" checked={showResolved} onChange={(event) => setShowResolved(event.currentTarget.checked)} /> Show resolved</label>
            <span class="rl-grow" />
            <button class="rl-primary" onClick={sendComment} disabled={!draft.trim() || !file}>Comment</button>
          </div>
        </div>
        <h2>{openCount} open thread{openCount === 1 ? '' : 's'}</h2>
        {visible.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} active={thread.id === active} otherFile={thread.file !== file} onFocus={() => focusThread(thread)} change={(edit) => changeEdit(thread, edit)} act={act} />
        ))}
      </aside>

      {(modal || server.merge.question) && (
        <Modal
          state={server.merge.question ? { kind: 'merge', question: server.merge.question } : modal}
          server={server}
          close={() => setModal(null)}
          act={act}
          say={say}
          refreshGit={refreshGit}
          open={(path, line) => openFile(path, (e) => line && e.revealLine(line))}
        />
      )}
      {toast && <div class={`rl-toast ${toast.error ? 'rl-error' : ''}`} onClick={() => setToast(null)}>{toast.text}</div>}
    </div>
  )
}

render(<App />, document.getElementById('app')!)
