import { PROSE, render as rendered } from './notebook.ts'
import { render } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { createEditor, type Mark } from './editor.ts'
import { createPdfPane } from './pdf.ts'
import { locate, commonEnds, diffWords } from '../server/text.ts'
import { api, appCommands, download, listDir, setFlush, type Act, type Command } from './api.ts'
import { Modal, type ModalState, type Say } from './modals.tsx'
import { Palette } from './palette.tsx'
import { ThreadCard } from './thread.tsx'
import { Icon } from './icons.tsx'
import { isNotebook } from '../server/notebook.ts'

const SAVE_DELAY_MS = 300
const FOLLOW_DELAY_MS = 400
const MAC = /Mac/.test(navigator.platform)

/** Pane sizes: the side panes in px, `split` as the editor's share of the room it has with the preview. */
const LAYOUT = { tree: 200, threads: 350, split: 0.5, hideTree: false, hidePreview: false, hideThreads: false }
const RANGE = { tree: [120, 480], threads: [240, 640], split: [0.15, 0.85] } as const
type Pane = keyof typeof RANGE
type Hide = 'hideTree' | 'hidePreview' | 'hideThreads'

/** State kept in the browser across reloads. */
function useStored<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try { return JSON.parse(localStorage[key]) ?? initial } catch { return initial }
  })
  useEffect(() => { localStorage[key] = JSON.stringify(value) }, [value])
  return [value, setValue] as const
}

/** The border between two panes. `onDrag` gets the x it should move to, from the pointer or the arrow keys; `at` is where it stands in its range, 0 to 1. */
function Sash({ area, label, at, onDrag, onReset }: { area: Pane; label: string; at: number; onDrag: (x: number) => void; onReset: () => void }) {
  return (
    <div
      class={`rl-sash rl-sash-${area}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(at * 100)}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId) }}
      onPointerMove={(event) => event.currentTarget.hasPointerCapture(event.pointerId) && onDrag(event.clientX)}
      onDblClick={onReset}
      onKeyDown={(event) => {
        const step = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0
        if (!step) return
        event.preventDefault()
        const box = event.currentTarget.getBoundingClientRect()
        onDrag(box.left + box.width / 2 + step)
      }}
    />
  )
}

type TreeProps = {
  file: string; counts: Map<string, number>; closed: string[]; toggle: (dir: string) => void; open: (path: string) => void
  /** Opens the context menu of a file or a folder (which ends in '/'). */
  menu: (event: MouseEvent, path: string) => void
  rename: (path: string) => void; trash: (path: string) => void
}

/** A context menu opened from the keyboard has no pointer position: it opens under its row. */
const menuAt = (event: MouseEvent) => {
  if (event.clientX || event.clientY) return { x: event.clientX, y: event.clientY }
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  return { x: box.left + 16, y: box.bottom }
}

type MenuItem = { label: string; keys?: string; danger?: boolean; run: () => void } | '-'

/** A context menu at `x`, `y`: arrow keys move, Enter runs, Esc or a click elsewhere closes. */
function Menu({ x, y, items, close }: { x: number; y: number; items: MenuItem[]; close: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const menu = box.current!
    // kept inside the window
    const { width, height } = menu.getBoundingClientRect()
    menu.style.left = `${Math.min(x, innerWidth - width - 4)}px`
    menu.style.top = `${Math.min(y, innerHeight - height - 4)}px`
    menu.querySelector<HTMLElement>('button')?.focus()
    const away = (event: Event) => !menu.contains(event.target as Node) && close()
    addEventListener('pointerdown', away, true)
    addEventListener('blur', close)
    addEventListener('resize', close)
    return () => { removeEventListener('pointerdown', away, true); removeEventListener('blur', close); removeEventListener('resize', close) }
  }, [])
  return (
    <div
      ref={box}
      class="rl-menu"
      role="menu"
      style={{ left: x, top: y }}
      onKeyDown={(event) => {
        const buttons = [...box.current!.querySelectorAll('button')]
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement)
        const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
        if (step) buttons[(at + step + buttons.length) % buttons.length].focus()
        else if (event.key === 'Escape' || event.key === 'Tab') close()
        else return
        event.preventDefault()
      }}
    >
      {items.map((item) => item === '-' ? <hr /> : (
        <button role="menuitem" class={item.danger ? 'rl-danger-item' : ''} onClick={() => { close(); item.run() }}>
          <span>{item.label}</span>{item.keys && <kbd>{item.keys}</kbd>}
        </button>
      ))}
    </div>
  )
}

/** A file of the tree. `hide` is how much of its path the folders above it already show. */
function FileRow({ path, hide, depth, file, counts, open, menu, rename, trash }: { path: string; hide: number; depth: number } & TreeProps) {
  const slash = path.lastIndexOf('/') + 1
  return (
    <button
      class={path === file ? 'on' : ''}
      aria-current={path === file}
      style={{ paddingLeft: `${8 + depth * 14}px` }}
      onClick={() => open(path)}
      onContextMenu={(event) => menu(event, path)}
      onKeyDown={(event) => {
        if (event.key === 'F2' || (MAC && event.key === 'Enter')) rename(path)
        else if ((MAC ? event.metaKey : true) && (event.key === 'Backspace' || event.key === 'Delete')) trash(path)
        else return
        event.preventDefault()
      }}
      draggable
      onDragStart={(event) => {
        const url = `${location.origin}/api/raw?path=${encodeURIComponent(path)}`
        // DownloadURL: Chromium copies the file where it is dropped (Finder, the desktop, a mail); elsewhere, and in the editor, the path is dropped
        event.dataTransfer!.setData('DownloadURL', `application/octet-stream:${path.slice(slash)}:${url}`)
        event.dataTransfer!.setData('text/plain', path)
        event.dataTransfer!.effectAllowed = 'copy'
      }}
      title={path}
    >
      <span class="rl-name"><span class="rl-dir">{path.slice(hide, slash)}</span>{path.slice(slash)}</span>
      {counts.get(path) && <b>{counts.get(path)}</b>}
    </button>
  )
}

/** What is in `dir`, folders first. A closed folder shows how many open threads are inside it. */
function Folder({ paths, dir, depth, ...tree }: { paths: string[]; dir: string; depth: number } & TreeProps) {
  const { folders, files } = listDir(paths, dir)
  return (
    <>
      {folders.map(([folder, inside]) => {
        const shut = tree.closed.includes(folder)
        const count = inside.reduce((sum, path) => sum + (tree.counts.get(path) ?? 0), 0)
        return (
          <>
            <button class="rl-folder" aria-expanded={!shut} style={{ paddingLeft: `${8 + depth * 14}px` }} onClick={() => tree.toggle(folder)} onContextMenu={(event) => tree.menu(event, folder)}
              onKeyDown={(event) => {
                // the arrows of a tree: right opens a folder, left closes it
                if ((event.key === 'ArrowRight' && shut) || (event.key === 'ArrowLeft' && !shut)) { event.preventDefault(); tree.toggle(folder) }
              }}>
              <span class="rl-name">{folder.slice(dir.length, -1)}</span>
              {shut && count > 0 && <b>{count}</b>}
            </button>
            {!shut && <Folder {...tree} paths={inside} dir={folder} depth={depth + 1} />}
          </>
        )
      })}
      {files.map((path) => <FileRow {...tree} path={path} hide={dir.length} depth={depth} />)}
    </>
  )
}

/** A top bar button that shows or hides a pane; the bar in its icon stands where the pane does. */
function PaneToggle({ label, x, shown, disabled, toggle }: { label: string; x: number; shown: boolean; disabled?: boolean; toggle: () => void }) {
  return (
    <button class="rl-pane" aria-pressed={shown} aria-label={label} title={`${shown ? 'Hide' : 'Show'} ${label}`} disabled={disabled} onClick={toggle}>
      <svg viewBox="0 0 16 12" width="16" height="12" aria-hidden="true">
        <rect x=".5" y=".5" width="15" height="11" rx="2" fill="none" stroke="currentColor" />
        <rect x={x} y="2" width="3.5" height="8" rx="1" fill="currentColor" />
      </svg>
    </button>
  )
}

const EMPTY = {
  project: { name: '', git: false, superproject: null },
  settings: { mode: 'suggest', model: '', effort: '', bumpParentPointer: false, texRoot: '', goals: {} },
  threads: [],
  jobs: [],
  load: { running: 0, queued: 0 },
  build: { status: 'idle', errors: [], warnings: [], hasPdf: false, version: 0 },
  merge: { question: null },
}

const isTex = (file: string) => /\.(tex|bib|sty|cls)$/i.test(file)

/** A proposed edit drawn into the text at `at`: each deleted stretch struck through, each added one shown after it. */
function editMarks(at: number, edit: any, thread: string): Mark[] {
  const marks: Mark[] = []
  let pos = at
  // the deletion that the next addition replaces
  let struck: Mark | undefined
  for (const change of diffWords(edit.old, edit.new)) {
    if (change.kind === 'add') {
      if (struck) struck.insert = change.text
      else marks.push({ from: pos, to: pos, cls: 'rl-del', thread, insert: change.text })
      struck = undefined
      continue
    }
    struck = change.kind === 'del' ? { from: pos, to: pos + change.text.length, cls: 'rl-del', thread } : undefined
    if (struck) marks.push(struck)
    pos += change.text.length
  }
  return marks
}

function marksFor(threads: any[], file: string, doc: string, active: string | null): Mark[] {
  const marks: Mark[] = []
  for (const thread of threads) {
    if (thread.status === 'resolved' && thread.id !== active) {
      const at = thread.file === file && thread.quote ? locate(doc, thread.quote, thread.pos) : -1
      const last = thread.messages.findLast((message: any) => message.text)?.text ?? ''
      // only the dot, at the passage's end: the passage itself stays unmarked
      if (at >= 0) marks.push({ from: at + thread.quote.length, to: at + thread.quote.length, cls: '', thread: thread.id, dot: `Resolved thread${last ? `: ${last.slice(0, 120)}` : ''}` })
      continue
    }
    const anchor = thread.file === file && thread.quote ? locate(doc, thread.quote, thread.pos) : -1
    if (anchor >= 0) marks.push({ from: anchor, to: anchor + thread.quote.length, cls: thread.id === active ? `rl-anchor rl-active rl-${thread.status}` : 'rl-anchor', thread: thread.id })
    const hint = thread.file === file && thread.quote ? (anchor >= 0 ? anchor : thread.pos) : undefined
    for (const edit of thread.edits) {
      if (edit.file !== file) continue
      if (edit.status === 'proposed') {
        const at = locate(doc, edit.old, hint)
        if (at >= 0) marks.push(...editMarks(at, edit, thread.id))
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
  const [active, setActive] = useState<string | null>(null)
  const [modal, setModal] = useState<ModalState>(null)
  const [gitStatus, setGitStatus] = useState<any>(null)
  const [toast, setToast] = useState<{ text: string; error: boolean; action?: Parameters<Say>[2] } | null>(null)
  const [showResolved, setShowResolved] = useState(false)
  const [thisFile, setThisFile] = useStored('rl-this-file', false)
  /** what the left pane lists: the files, the LaTeX document's headings, or the notes to come back to */
  const [navView, setNavView] = useStored<'files' | 'outline' | 'todos'>('rl-nav', 'files')
  const [outline, setOutline] = useState<{ file: string; line: number; level: number; title: string; words: number }[]>([])
  /** words the document has gained today */
  const [today, setToday] = useState(0)
  const [todos, setTodos] = useState<{ file: string; line: number; text: string }[]>([])
  const refreshOutline = () => {
    api('GET', '/api/tex/outline').then(({ headings, today }) => { setOutline(headings); setToday(today) }, () => {})
    api('GET', '/api/tex/todos').then(setTodos, () => {})
  }
  const [palette, setPalette] = useState(false)
  /** whether the PDF scrolls along to where the cursor is */
  const [follow, setFollow] = useStored('rl-follow', true)
  const following = useRef(follow)
  following.current = follow
  const followTimer = useRef<number>(undefined)
  const [busy, setBusy] = useState('')
  const [offline, setOffline] = useState(false)
  const [filter, setFilter] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null)
  const root = useRef('')
  /** Whether a cell of the open notebook is running or waiting to. */
  const [running, setRunning] = useState(false)
  /** Counts the changes on disk to the open file. */
  const [diskVersion, setDiskVersion] = useState(0)
  const [storedLayout, setLayout] = useStored('rl-layout', LAYOUT)
  const layout = { ...LAYOUT, ...storedLayout }
  // shortcut: one list for every project served on this port, so a folder name two projects share closes in both; key it by project if that bites
  const [closed, setClosed] = useStored<string[]>('rl-closed', [])
  /** A CSS color-scheme: 'light dark' follows the system. */
  const [scheme, setScheme] = useStored('rl-scheme', 'light dark')

  const editorHost = useRef<HTMLDivElement>(null)
  const pdfHost = useRef<HTMLDivElement>(null)
  const finder = useRef<HTMLInputElement>(null)
  const editor = useRef<ReturnType<typeof createEditor>>(undefined)
  const pdf = useRef<ReturnType<typeof createPdfPane>>(undefined)
  const [pdfZoom, setPdfZoom] = useState(1)
  /** the search in the PDF while its box is open: what it looks for, how many matches, and which one is shown */
  const [pdfFind, setPdfFind] = useState<{ query: string; count: number; at: number } | null>(null)
  const pdfFindBox = useRef<HTMLInputElement>(null)
  const findTimer = useRef<number>(undefined)
  const current = useRef('')
  const dirty = useRef(false)
  const saveTimer = useRef<number>(undefined)

  const say: Say = (text, error = false, action) => {
    setToast({ text, error, action })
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
    try {
      await api('PUT', '/api/file', { path: current.current, text: editor.current!.text() })
    } catch (error) {
      // still unsaved: the next change sent to the server, or the server coming back, tries again
      dirty.current = true
      throw error
    }
  }
  /** Shows a pane if it is hidden and puts the keyboard in its input. */
  const reach = (hide: Hide, input: { current: HTMLElement | null }) => {
    setLayout((l) => ({ ...l, [hide]: false }))
    setTimeout(() => input.current?.focus())
  }
  const togglePane = (hide: Hide) => setLayout((l) => ({ ...l, [hide]: !l[hide] }))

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
  const showInPdf = (line: number, quiet = false, onlyIfHidden = false) =>
    act(async () => {
      const spot = await api('POST', '/api/source-to-pdf', { file: current.current, line })
      if (spot?.page) pdf.current!.goto(spot.page, spot.y, onlyIfHidden)
      else if (!quiet) say('No PDF position for this line')
    })
  /** Opens the source behind a point of the PDF (PDF points from the top left of `page`). */
  const showInSource = (page: number, x: number, y: number) =>
    act(async () => {
      const source = await api('POST', '/api/pdf-to-source', { page, x, y })
      if (source?.file) await openFile(source.file, (e) => e.revealLine(source.line))
    })
  /** Runs code cells of the open notebook, all without `indexes`. */
  const runCells = (indexes?: number[]) => act(() => api('POST', '/api/notebook/run', { file: current.current, cells: indexes }))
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
    pdf.current = createPdfPane(pdfHost.current!, showInSource, setPdfZoom)
    editor.current = createEditor(editorHost.current!, {
      edit: () => {
        dirty.current = true
        setDocVersion((v) => v + 1)
        clearTimeout(saveTimer.current)
        saveTimer.current = window.setTimeout(() => act(save), SAVE_DELAY_MS)
      },
      thread: (id) => {
        setActive(id)
        setLayout((l) => ({ ...l, hideThreads: false }))
        // a card that is already active does not scroll itself again
        requestAnimationFrame(() => document.querySelector(`.rl-threads [data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' }))
      },
      toPdf: (line) => showInPdf(line),
      moved: () => {
        clearTimeout(followTimer.current)
        if (!following.current || !/\.tex$/i.test(current.current)) return
        followTimer.current = window.setTimeout(() => showInPdf(editor.current!.cursorLine(), true, true), FOLLOW_DELAY_MS)
      },
      comment: async (text, on) => !!(await startThread({ quote: on.text, pos: on.from, text })),
      open: (path, line) => act(() => openFile(path, (e) => e.revealLine(line))),
      rename: (kind, name) => {
        const to = prompt(`Rename ${name} in every file to`, name)?.trim()
        if (!to || to === name) return
        const change = (from: string, to: string, undo?: Parameters<Say>[2]) =>
          act(async () => {
            const { files } = await api('POST', '/api/tex/rename', { kind, from, to })
            await reload(current.current)
            say(`Renamed ${from} to ${to} in ${files} file${files === 1 ? '' : 's'}`, false, undo)
          })
        // the new name was free, so renaming it back finds just what this changes
        change(name, to, { label: 'Undo', run: () => change(to, name) })
      },
      image: (image) =>
        act(async () => {
          const url = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(reader.result as string)
            reader.onerror = () => reject(reader.error)
            reader.readAsDataURL(image)
          })
          return (await api('POST', '/api/tex/image', { name: image.name, data: url.slice(url.indexOf(',') + 1) })).path as string
        }),
      run: (index) => {
        if (!isNotebook(current.current)) return false
        runCells([index])
        return true
      },
    })

    const onKey = (event: KeyboardEvent) => {
      // taken by the editor: Cmd+B on a selection in LaTeX makes it bold
      if (!(MAC ? event.metaKey : event.ctrlKey) || event.defaultPrevented) return
      if (event.shiftKey) {
        if (event.key.toLowerCase() !== 'f') return
        event.preventDefault()
        return setModal({ kind: 'replace' })
      }
      // with Alt held the key is another character, so that one goes by its place on the keyboard
      const key = event.altKey ? event.code : event.key.toLowerCase()
      const ask = document.querySelector<HTMLTextAreaElement>('.rl-ask textarea')
      if (key === 'KeyM' && ask) ask.focus()
      else if (key === 'k' || key === 'p') setPalette((shown) => !shown)
      else if (key === 'b') togglePane('hideTree')
      // in the PDF pane Cmd+F searches the PDF; in the editor CodeMirror has it
      else if (key === 'f' && (document.activeElement as HTMLElement | null)?.closest('.rl-preview')) openPdfFind()
      // api() saves pending typing first; the finished build reloads the PDF
      else if (key === 's') act(() => api('POST', '/api/build'))
      else return
      event.preventDefault()
    }
    addEventListener('keydown', onKey)

    let events: EventSource
    let retry: number
    const connect = () => {
      events = new EventSource('/api/events')
      events.addEventListener('error', () => {
        setOffline(true)
        // the browser retries by itself only while CONNECTING; once CLOSED (a 403, a non-stream reply) it never does
        if (events.readyState === EventSource.CLOSED) retry = window.setTimeout(connect, 2000)
      })
      events.addEventListener('open', () => {
        setOffline(false)
        editor.current!.recheck()
        // a restarted server has forgotten which chapter is in view; this also saves what could not be saved without it
        if (current.current) api('POST', '/api/focus', { file: current.current }).catch(() => {})
      })
      events.addEventListener('state', (event) => setServer(JSON.parse((event as MessageEvent).data)))
      let gitTimer: number
      events.addEventListener('file', (event) => {
        const { path } = JSON.parse((event as MessageEvent).data)
        clearTimeout(gitTimer)
        gitTimer = window.setTimeout(refreshGit, 500)
        api('GET', '/api/tree').then(setFiles)
        refreshOutline()
        editor.current!.recheck()
        reload(path)
        if (path === current.current) setDiskVersion((v) => v + 1)
      })
    }
    connect()

    refreshGit()
    refreshOutline()
    api('GET', '/api/root').then(({ root: dir }) => (root.current = dir), () => {})
    api('GET', '/api/tree').then(async (tree: string[]) => {
      setFiles(tree)
      const wanted = decodeURIComponent(location.hash.slice(1))
      const { root } = await api('GET', '/api/tex-root')
      const first = tree.includes(wanted) ? wanted : (root ?? tree[0])
      if (first) openFile(first)
    })
    return () => { clearTimeout(retry); events.close(); removeEventListener('keydown', onKey) }
  }, [])

  useEffect(() => {
    document.title = [file.split('/').pop(), server.project.name, 'Redline'].filter(Boolean).join(' · ')
  }, [file, server.project.name])
  useEffect(() => {
    document.documentElement.style.colorScheme = scheme
    // a notebook's frames are documents of their own
    for (const frame of document.querySelectorAll<HTMLIFrameElement>('.rl-cm iframe')) frame.contentDocument!.documentElement.style.colorScheme = scheme
    const system = matchMedia('(prefers-color-scheme: dark)')
    const apply = () => editor.current!.setDark(scheme === 'dark' || (scheme === 'light dark' && system.matches))
    apply()
    system.addEventListener('change', apply)
    return () => system.removeEventListener('change', apply)
  }, [scheme])
  // the open file is always in sight in the tree
  useEffect(() => setClosed((dirs) => dirs.filter((dir) => !file.startsWith(dir))), [file])

  const doc = useMemo(() => editor.current?.text() ?? '', [docVersion, file])
  useEffect(() => {
    const here = (issue: { file: string }) => issue.file === file
    editor.current?.setIssues([
      ...server.build.errors.filter(here).map((e: any) => ({ ...e, severity: 'error' as const })),
      ...server.build.warnings.filter(here).map((w: any) => ({ ...w, severity: 'warning' as const })),
    ])
  }, [server.build.errors, server.build.warnings, file])
  const threads: any[] = server.threads

  useEffect(() => {
    editor.current?.setMarks(marksFor(threads, file, doc, active))
  }, [server, file, doc, active])

  const notebook = isNotebook(file)
  useEffect(() => {
    setRunning(false)
    if (!notebook) return
    api('GET', `/api/notebook?path=${encodeURIComponent(file)}`).then(({ cells, language }) => {
      if (file !== current.current) return
      editor.current!.setCells(cells, language)
      setRunning(cells.some((cell: any) => cell.busy))
    }, () => {})
  }, [file, diskVersion])

  const buildVersion = server.build.version
  const shownChapter = useRef<string | null | undefined>(undefined)
  // the last PDF stays in the pane after a build that made none
  const [pdfLoaded, setPdfLoaded] = useState(false)
  useEffect(() => {
    if (!server.build.hasPdf) return
    // a PDF with other pages than the last one: scroll it to where the cursor is
    const otherPages = shownChapter.current !== server.build.chapter
    shownChapter.current = server.build.chapter
    pdf.current!.load(`/api/pdf?v=${buildVersion}`).then(
      () => {
        setPdfLoaded(true)
        if (otherPages && editor.current) showInPdf(editor.current.cursorLine(), true)
        // a search that is open finds again in the new PDF
        setPdfFind((find) => { if (find?.query) searchPdf(find.query); return find })
      },
      (error) => say(`PDF: ${error.message}`, true),
    )
  }, [buildVersion, server.build.hasPdf])

  useEffect(() => { refreshGit() }, [server.merge.question])

  const searchPdf = (query: string) => pdf.current!.search(query).then(({ count, at }) => setPdfFind((find) => find && { ...find, count, at }))
  const openPdfFind = () => {
    setPdfFind((find) => find ?? { query: '', count: 0, at: 0 })
    setTimeout(() => pdfFindBox.current?.select())
  }
  const closePdfFind = () => {
    setPdfFind(null)
    pdf.current!.search('')
    pdfHost.current!.focus()
  }

  /** the outline's highest heading level, indented least */
  const topLevel = Math.min(...outline.map((heading) => heading.level))
  const showPdf = isTex(file)
  const isMarkdown = /\.(md|markdown)$/i.test(file)
  const hasPreview = showPdf || isMarkdown
  const previewShown = hasPreview && !layout.hidePreview
  // the side panes never take the editor's whole room in a narrow window
  const side = (hidden: boolean, width: number) => (hidden ? '0' : `min(${width}px, 40vw)`)
  const columns = `${side(layout.hideTree, layout.tree)} minmax(0, ${previewShown ? layout.split : 1}fr) minmax(0, ${previewShown ? 1 - layout.split : 0}fr) ${side(layout.hideThreads, layout.threads)}`
  const sash = (pane: Pane, label: string, size: (x: number) => number) => {
    const [min, max] = RANGE[pane]
    return (
      <Sash
        area={pane}
        label={label}
        at={(layout[pane] - min) / (max - min)}
        onDrag={(x) => setLayout((l) => ({ ...l, [pane]: Math.min(Math.max(size(x), min), max) }))}
        onReset={() => setLayout((l) => ({ ...l, [pane]: LAYOUT[pane] }))}
      />
    )
  }
  const counts = new Map<string, number>()
  for (const thread of threads) if (thread.status === 'open') counts.set(thread.file, (counts.get(thread.file) ?? 0) + 1)
  const matches = filter ? files.filter((path) => path.toLowerCase().includes(filter.toLowerCase())) : []
  const refreshTree = () => api('GET', '/api/tree').then((tree: string[]) => (setFiles(tree), tree))
  const copy = (text: string) => navigator.clipboard.writeText(text).then(() => say(`Copied ${text}`), () => say('Could not copy', true))
  const addCitation = () => {
    const doi = prompt('DOI or its link (looked up at doi.org)')?.trim()
    if (!doi) return
    act(async () => {
      const { key, file: bib, added } = await api('POST', '/api/tex/cite', { doi, file })
      say(added ? `Added ${key} to ${bib}` : `${bib} already has it as ${key}`)
      if (current.current !== bib) editor.current!.cite(key)
      else await reload(bib)
    })
  }
  const goalKey = (heading: { file: string; title: string }) => `${heading.file}\n${heading.title}`
  const setGoal = (heading: { file: string; title: string }) => {
    const { goals } = server.settings
    const answer = prompt(`How many words should “${heading.title}” get? Empty for no goal`, goals[goalKey(heading)] ?? '')
    if (answer === null) return
    const words = Math.round(Number(answer.replace(/[.,\s]/g, '')))
    if (!(words >= 0)) return say('That is not a number of words', true)
    const { [goalKey(heading)]: _, ...rest } = goals
    act(() => api('PUT', '/api/settings', { goals: words ? { ...rest, [goalKey(heading)]: words } : rest }))
  }
  const exportZip = () =>
    act(async () => {
      say('Building the document for the export…')
      const { files } = await api('POST', '/api/tex/export')
      download('/api/made?what=export', `${server.project.name}.zip`)
      say(`Exported ${files.length} files, the .tex ones without comments:\n${files.slice(0, 12).join('\n')}${files.length > 12 ? '\n…' : ''}`)
    })
  const newFile = (dir: string) => {
    const path = prompt('New file (.tex, .md, .ipynb, .bib, .txt …)', dir)?.trim()
    if (!path || path === dir) return
    act(async () => {
      await api('POST', '/api/new-file', { path })
      await refreshTree()
      setClosed((dirs) => dirs.filter((d) => !path.startsWith(d)))
      await openFile(path, (e) => e.focus())
    })
  }
  const rename = (path: string) => {
    const to = prompt('Rename to', path)?.trim()
    if (!to || to === path) return
    act(async () => {
      await api('POST', '/api/rename', { from: path, to })
      await refreshTree()
      // the open file was saved before the rename (api() saves first), so it simply opens under its new name
      if (path === current.current) { current.current = ''; await openFile(to) }
    })
  }
  const trash = (path: string) => {
    if (!confirm(`Move ${path} to the Trash?`)) return
    act(async () => {
      await api('POST', '/api/trash', { path })
      const tree = await refreshTree()
      if (path === current.current && tree[0]) { current.current = ''; await openFile(tree[0]) }
    })
  }
  const pathItems = (path: string): MenuItem[] => [
    { label: MAC ? 'Reveal in Finder' : 'Show in folder', run: () => act(() => api('POST', '/api/reveal', { path })) },
    { label: 'Copy path', run: () => copy(`${root.current}/${path.replace(/\/$/, '')}`) },
    { label: 'Copy relative path', run: () => copy(path.replace(/\/$/, '')) },
  ]
  const openMenu = (event: MouseEvent, path: string) => {
    event.preventDefault()
    event.stopPropagation()
    const items: MenuItem[] = path.endsWith('/')
      ? [{ label: 'New file…', run: () => newFile(path) }, '-', ...pathItems(path)]
      : [
          { label: 'Open', run: () => act(() => openFile(path)) },
          { label: 'Open in default app', run: () => act(() => api('POST', '/api/open-external', { path })) },
          '-',
          ...pathItems(path),
          '-',
          { label: 'Rename…', keys: MAC ? '↩' : 'F2', run: () => rename(path) },
          { label: 'Move to Trash', keys: MAC ? '⌘⌫' : 'Del', danger: true, run: () => trash(path) },
        ]
    setMenu({ ...menuAt(event), items })
  }
  const tree: TreeProps = {
    file,
    counts,
    closed,
    toggle: (dir) => setClosed((dirs) => (dirs.includes(dir) ? dirs.filter((d) => d !== dir) : [...dirs, dir])),
    open: (path) => act(() => openFile(path)),
    menu: openMenu,
    rename,
    trash,
  }
  // a thread that resolved itself under the user's hands stays until another is picked
  const visible = threads
    .filter((t) => (showResolved || t.status === 'open' || t.id === active) && (!thisFile || t.file === file))
    .map((t) => ({ ...t, at: t.file === file && t.quote ? locate(doc, t.quote, t.pos) : -1 }))
    .sort((a, b) => Number(b.file === file) - Number(a.file === file) || a.file.localeCompare(b.file) || a.at - b.at)
  const open = visible.filter((t) => t.status === 'open')
  const idle = open.filter((t) => !t.run)
  const resolved = showResolved ? visible.filter((t) => t.status === 'resolved') : []
  const waiting = visible.filter((t) => t.edits.some((e: any) => e.status === 'proposed' && !e.stale))
  const waitingEdits = waiting.flatMap((t) => t.edits.filter((e: any) => e.status === 'proposed' && !e.stale)).length
  const ids = (list: any[]) => list.map((t) => t.id)
  /** Resolves, reopens or deletes threads, or accepts their waiting edits. */
  const manage = (which: string[], action: string) =>
    act(async () => {
      const { failed } = await api('POST', '/api/threads', { threads: which, action })
      if (failed.length) say(`${failed.length} edit${failed.length === 1 ? ' is' : 's are'} out of date and still waiting`, true)
      // put away by hand, a thread leaves the list at once
      if (action === 'resolve' || action === 'delete') setActive((id) => (id && which.includes(id) ? null : id))
    })
  const working = server.load.running + server.load.queued + server.jobs.length

  const focusThread = (thread: any) => {
    setActive(thread.id)
    return openFile(thread.file, (e) => {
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
  /** Starts a thread on the open file and shows it; undefined if that failed. */
  function startThread(body: { quote: string | null; pos: number; text: string }) {
    return act(async () => {
      const id = await api('POST', '/api/comment', { file: current.current, ...body })
      setActive(id)
      setLayout((l) => ({ ...l, hideThreads: false }))
      return id
    })
  }
  const downloadPdf = () => download('/api/pdf?whole', `${server.project.name}.pdf`)
  const pull = async () => {
    setBusy('pull')
    const result = await act(() => api('POST', '/api/git/pull'))
    if (result) say(result.note)
    if (result?.from) setModal({ kind: 'diff', from: result.from })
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

  /** Every action the command menu offers here and now. */
  const commands = (): Command[] => {
    const mod = (key: string) => (MAC ? `⌘${key}` : `Ctrl+${key}`)
    const shift = (key: string) => (MAC ? `⇧⌘${key}` : `Ctrl+Shift+${key}`)
    const inText = (command: Parameters<NonNullable<typeof editor.current>['run']>[0], otherwise: string) => () => { if (!editor.current!.run(command)) say(otherwise, true) }
    const when = (on: unknown, ...list: Command[]) => (on ? list : [])
    const texText = /\.tex$/i.test(file)
    const { git } = server.project
    // the heading the cursor is under
    const heading = outline.findLast((heading) => heading.file === file && heading.line <= (editor.current?.cursorLine() ?? 0))
    return [
      { name: 'Go to file…', run: () => { setNavView('files'); reach('hideTree', finder) } },
      ...when(file, { name: 'Search in this file', keys: mod('F'), run: inText('find', '') }),
      { name: 'Search and replace in every file…', keys: shift('F'), run: () => setModal({ kind: 'replace' }) },
      ...appCommands(),
      { name: 'New file…', run: () => newFile('') },
      ...when(file,
        { name: 'Rename this file…', run: () => rename(file) },
        { name: 'Move this file to the Trash…', run: () => trash(file) },
        { name: MAC ? 'Reveal this file in Finder' : 'Show this file in its folder', run: () => act(() => api('POST', '/api/reveal', { path: file })) },
        { name: 'Open this file in its default app', run: () => act(() => api('POST', '/api/open-external', { path: file })) },
        { name: 'Copy the path of this file', run: () => copy(`${root.current}/${file}`) },
        { name: 'Copy the relative path of this file', run: () => copy(file) }),
      ...when(texText,
        { name: 'Align the columns of this table', keys: shift('A'), run: inText('align', 'The cursor is not in a table or an aligned formula') },
        { name: 'Turn the selected CSV into a table', run: inText('table', 'Select lines with the same number of cells first, separated by tabs, commas or semicolons') },
        { name: 'Wrap in an environment', keys: shift('E'), run: inText('wrap', '') }),
      ...when(showPdf,
        { name: 'Add a citation from a DOI…', run: addCitation },
        { name: 'Check before handing in…', run: () => setModal({ kind: 'check' }) },
        { name: 'Build the PDF', keys: mod('S'), run: () => act(() => api('POST', '/api/build')) },
        { name: 'Show the cursor in the PDF', keys: mod('J'), run: () => showInPdf(editor.current!.cursorLine()) },
        { name: follow ? 'PDF: stop following the cursor' : 'PDF: follow the cursor', run: () => setFollow(!follow) },
        { name: 'Find in the PDF', run: () => { setLayout((l) => ({ ...l, hidePreview: false })); openPdfFind() } },
        { name: 'Download the PDF', run: downloadPdf },
        { name: 'Export for arXiv or a journal (zip)', run: exportZip }),
      ...when(showPdf && git, { name: 'PDF of what changed since a commit…', run: () => setModal({ kind: 'marked' }) }),
      ...when(showPdf && server.build.errors.length, { name: 'Show the build errors', run: () => setModal({ kind: 'errors' }) }),
      ...when(showPdf && server.build.canChapter, { name: server.settings.chapterOnly ? 'PDF: show the whole document' : 'PDF: show this chapter only', run: () => act(() => api('PUT', '/api/settings', { chapterOnly: !server.settings.chapterOnly })) }),
      ...when(outline.length, { name: 'Show the outline', run: () => { setNavView('outline'); setLayout((l) => ({ ...l, hideTree: false })) } }),
      ...when(todos.length, { name: 'Show the to-dos', run: () => { setNavView('todos'); setLayout((l) => ({ ...l, hideTree: false })) } }),
      ...when(heading, { name: `Set a word goal for “${heading?.title}”…`, run: () => setGoal(heading!) }),
      ...when(notebook,
        { name: 'Run all cells', run: () => runCells() },
        { name: 'Restart the kernel', run: () => act(() => api('POST', '/api/notebook/stop', { file, restart: true })) }),
      ...when(git && file,
        { name: 'Ask the AI to review recent changes…', run: () => setModal({ kind: 'review', file }) },
        { name: 'History of this file', run: () => setModal({ kind: 'history', file }) }),
      ...when(git,
        { name: 'Changes since the last commit', run: () => setModal({ kind: 'diff' }) },
        { name: 'Pull', run: pull },
        { name: 'Land: commit and push…', run: land }),
      { name: layout.hideTree ? 'Show the files' : 'Hide the files', keys: mod('B'), run: () => togglePane('hideTree') },
      ...when(hasPreview, { name: layout.hidePreview ? 'Show the preview' : 'Hide the preview', run: () => togglePane('hidePreview') }),
      { name: layout.hideThreads ? 'Show the threads' : 'Hide the threads', run: () => togglePane('hideThreads') },
      ...(['light dark', 'light', 'dark'] as const).filter((other) => other !== scheme).map((other) => ({ name: `Theme: ${{ 'light dark': 'match the system', light: 'light', dark: 'dark' }[other]}`, run: () => setScheme(other) })),
      { name: 'Settings…', run: () => setModal({ kind: 'settings' }) },
      // every file under its path, so that typing a name opens it
      ...files.map((path) => ({ name: path, run: () => { act(() => openFile(path)) } })),
    ]
  }

  return (
    <div class="rl-app" style={{ gridTemplateColumns: columns }}>
      <header class="rl-top">
        <h1>Redline</h1>
        <span class="rl-project">{server.project.name}</span>
        <button class="rl-iconbtn" aria-label="Review recent changes" title="Review recent changes" onClick={() => setModal({ kind: 'review', file })} disabled={!file || !server.project.git}><Icon name="review" /></button>
        <button class="rl-iconbtn" aria-label="Commands" title={`Commands (${MAC ? '⌘K or ⌘P' : 'Ctrl+K or Ctrl+P'})`} onClick={() => setPalette(true)}><Icon name="commands" /></button>
        <span class="rl-grow" />
        {offline && <span class="rl-chip rl-build-failed" role="status">Offline · edits save when Redline is back</span>}
        {working > 0 && (
          <span class="rl-chip rl-working" title={server.jobs.map((j: any) => `${j.label}: ${j.activity.at(-1)?.label ?? 'starting'}`).join('\n')}>
            <i class="rl-spin" /> {server.jobs[0] ? `${server.jobs[0].label}${server.jobs[0].activity.at(-1) ? ` · ${server.jobs[0].activity.at(-1).label}` : ''}` : `${server.load.running} running${server.load.queued ? ` · ${server.load.queued} queued` : ''}`}
          </span>
        )}
        {showPdf && server.build.status !== 'idle' && (
          <button class={`rl-chip rl-build-${server.build.status}`} onClick={() => server.build.errors.length && setModal({ kind: 'errors' })}>
            {server.build.status === 'building' ? 'Building PDF…' : server.build.status === 'ok' ? 'PDF up to date' : `PDF failed · ${server.build.errors.length} error${server.build.errors.length === 1 ? '' : 's'}`}
          </button>
        )}
        {showPdf && <button class="rl-iconbtn" disabled={!server.build.hasPdf} aria-label="Download PDF" title="Download the whole PDF (builds it first when the preview shows one chapter)" onClick={downloadPdf}><Icon name="download" /></button>}
        {server.project.git && (
          <>
            <button class="rl-iconbtn" aria-label="History" title="History" onClick={() => setModal({ kind: 'history', file })} disabled={!file}><Icon name="history" /></button>
            <button class="rl-iconbtn" aria-label="Changes" title="Changes" onClick={() => setModal({ kind: 'diff' })}><Icon name="changes" />{gitStatus?.files.length || ''}</button>
            {gitStatus?.merging && <button class="rl-danger" onClick={() => act(() => api('POST', '/api/git/abort')).then(refreshGit)}>Abort merge</button>}
            <button class="rl-iconbtn" aria-label={busy === 'pull' ? 'Pulling' : 'Pull'} title={busy === 'pull' ? 'Pulling…' : 'Pull'} onClick={pull} disabled={!!busy}>{busy === 'pull' ? <i class="rl-spin" /> : <Icon name="pull" />}{gitStatus?.behind || ''}</button>
            <button class="rl-primary rl-iconbtn" aria-label="Land" title="Land" onClick={land} disabled={!!busy}><Icon name="land" /></button>
          </>
        )}
        <PaneToggle label={`files (${MAC ? '⌘' : 'Ctrl+'}B)`} x={2} shown={!layout.hideTree} toggle={() => togglePane('hideTree')} />
        <PaneToggle label="preview" x={7.5} shown={previewShown} disabled={!hasPreview} toggle={() => togglePane('hidePreview')} />
        <PaneToggle label="threads" x={10.5} shown={!layout.hideThreads} toggle={() => togglePane('hideThreads')} />
        <button class="rl-iconbtn" aria-label="Settings" title="Settings" onClick={() => setModal({ kind: 'settings' })}><Icon name="settings" /></button>
      </header>

      <nav class="rl-tree" hidden={layout.hideTree} onContextMenu={(event) => { event.preventDefault(); setMenu({ ...menuAt(event), items: [{ label: 'New file…', run: () => newFile('') }, '-', ...pathItems('')] }) }}>
        {outline.length + todos.length > 0 && (
          <div class="rl-navtabs" role="tablist">
            <button role="tab" aria-selected={navView === 'files'} onClick={() => setNavView('files')}>Files</button>
            <button role="tab" aria-selected={navView === 'outline'} onClick={() => setNavView('outline')}>Outline</button>
            {todos.length > 0 && <button role="tab" aria-selected={navView === 'todos'} onClick={() => setNavView('todos')}>To-do {todos.length}</button>}
          </div>
        )}
        {navView === 'todos' && todos.length > 0 ? (
          <div class="rl-outline">
            {todos.map((todo) => (
              <button class={todo.file === file ? 'here' : ''} title={`${todo.file}:${todo.line}`} onClick={() => act(() => openFile(todo.file, (e) => e.revealLine(todo.line)))}>
                <span>{todo.text}</span>
              </button>
            ))}
          </div>
        ) : navView === 'outline' && outline.length > 0 ? (
          <div class="rl-outline">
            {today !== 0 && <p class="rl-hint">{today > 0 ? '+' : '−'}{Math.abs(today).toLocaleString()} words today</p>}
            {outline.map((heading) => {
              const goal = server.settings.goals[goalKey(heading)]
              return (
              <button
                class={heading.file === file ? 'here' : ''}
                style={{ paddingLeft: `${8 + (heading.level - topLevel) * 12}px` }}
                title={`${heading.file}:${heading.line}\nRight-click to set a word goal`}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setMenu({ ...menuAt(event), items: [{ label: 'Set a word goal…', run: () => setGoal(heading) }] })
                }}
                // the PDF follows: a heading not in the chapter-only PDF stays quiet
                onClick={() => act(() => openFile(heading.file, (e) => { e.revealLine(heading.line); showInPdf(heading.line, true) }))}
              >
                <span>{heading.title}</span>
                <small class={goal && heading.words >= goal ? 'rl-reached' : ''} title="Words, without math, tables and commands">
                  {heading.words.toLocaleString()}{goal ? ` / ${goal.toLocaleString()}` : ''}
                  {goal && <progress max={goal} value={heading.words} aria-label={`Words of ${heading.title}`} />}
                </small>
              </button>
              )
            })}
          </div>
        ) : (
          <>
          <input
            ref={finder}
            class="rl-find"
            type="search"
            placeholder="Find file"
            aria-label="Find file"
            value={filter}
            onInput={(event) => setFilter(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && matches[0]) act(() => openFile(matches[0], (e) => e.focus()))
              if (event.key === 'Enter' || event.key === 'Escape') setFilter('')
              if (event.key === 'Escape') editor.current!.focus()
            }}
          />
          {filter ? matches.map((path) => <FileRow {...tree} path={path} hide={0} depth={0} />) : <Folder {...tree} paths={files} dir="" depth={0} />}
          {filter && !matches.length && <p class="rl-hint">No file matches.</p>}
          </>
        )}
      </nav>

      <main class="rl-editor">
        <div class="rl-filebar">
          <span class="rl-path">{file}</span>
          <span class="rl-grow" />
          {notebook && (
            <>
              <button title="Run every code cell from the top; a cell that fails stops the ones after it" onClick={() => runCells()}>Run all</button>
              <button title="Interrupt the running cell" disabled={!running} onClick={() => act(() => api('POST', '/api/notebook/stop', { file }))}>Interrupt</button>
              <button title="End the kernel and forget its variables; the next run starts a fresh one" onClick={() => act(() => api('POST', '/api/notebook/stop', { file, restart: true }))}>Restart kernel</button>
            </>
          )}
          {/\.(tex|bib)$/i.test(file) && <button title="Look a DOI up at doi.org, add its entry to the .bib file and cite it here" onClick={addCitation}>Add citation</button>}
          {showPdf && server.build.canChapter && (
            <button
              onClick={() => act(() => api('PUT', '/api/settings', { chapterOnly: !server.settings.chapterOnly }))}
              title="Chapter only builds faster: the PDF holds the chapter you opened last, without the bibliography. Page numbers and references come from the last whole build, and a new citation resolves only there."
            >
              PDF: {server.settings.chapterOnly ? 'chapter only' : 'whole document'}
            </button>
          )}
        </div>
        <div class="rl-cm" ref={editorHost} />
      </main>

      <section class="rl-preview" hidden={!previewShown}>
        {showPdf && pdfLoaded && (
          <div class="rl-pdftools">
            {pdfFind && (
              <>
                <input
                  ref={pdfFindBox}
                  type="search"
                  placeholder="Find in PDF"
                  aria-label="Find in the PDF"
                  value={pdfFind.query}
                  onInput={(event) => {
                    const query = event.currentTarget.value
                    setPdfFind({ query, count: 0, at: 0 })
                    clearTimeout(findTimer.current)
                    findTimer.current = window.setTimeout(() => searchPdf(query), 200)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') closePdfFind()
                    if (event.key !== 'Enter') return
                    const at = pdf.current!.step(event.shiftKey ? -1 : 1)
                    setPdfFind((find) => find && { ...find, at })
                  }}
                />
                <span class="rl-hint">{pdfFind.count ? `${pdfFind.at} / ${pdfFind.count}` : pdfFind.query ? 'No match' : ''}</span>
              </>
            )}
            <button class="rl-iconbtn" aria-label="Find in the PDF" title={`Find in the PDF (${MAC ? '⌘' : 'Ctrl+'}F in the PDF)`} onClick={() => (pdfFind ? closePdfFind() : openPdfFind())}><Icon name="search" /></button>
            <button aria-pressed={follow} title={follow ? 'The PDF follows the cursor; click to stop' : 'Have the PDF follow the cursor'} onClick={() => setFollow(!follow)}>Follow</button>
            <button aria-label="Zoom out" title="Zoom out" onClick={() => pdf.current!.setZoom(pdfZoom / 1.25)}>−</button>
            <button title="Fit the width (Ctrl+scroll or pinch to zoom)" onClick={() => pdf.current!.setZoom(1)}>{Math.round(pdfZoom * 100)}%</button>
            <button aria-label="Zoom in" title="Zoom in" onClick={() => pdf.current!.setZoom(pdfZoom * 1.25)}>+</button>
          </div>
        )}
        <div class="rl-pdf" ref={pdfHost} hidden={!showPdf} />
        {isMarkdown && (
          // sandboxed: scripts in a previewed file do not run (allow-same-origin only lets it load the math's stylesheet and fonts); as a document of its own it has to be told the scheme
          <iframe sandbox="allow-same-origin" srcdoc={`<style>:root{color-scheme:${scheme}}body{font:16px/1.65 Georgia,serif;max-width:42em;margin:2em auto;padding:0 1.5em;color:light-dark(#000323,#eef1fb);background:light-dark(#fff,#000323)}${PROSE}</style><link rel="stylesheet" href="/katex.min.css">${rendered(doc)}`} />
        )}
        {showPdf && !server.build.hasPdf && !pdfLoaded && <p class="rl-empty">{server.build.status === 'failed' ? 'The PDF did not build. Open the errors in the top bar.' : 'Building the PDF…'}</p>}
      </section>

      <aside class="rl-threads" hidden={layout.hideThreads}>
        <div class="rl-row rl-filters">
          <label><input type="checkbox" checked={showResolved} onChange={(event) => setShowResolved(event.currentTarget.checked)} /> Show resolved</label>
          <label title="List only the threads on the open file"><input type="checkbox" checked={thisFile} onChange={(event) => setThisFile(event.currentTarget.checked)} /> This file</label>
        </div>
        <h2>{open.length} open thread{open.length === 1 ? '' : 's'}</h2>
        <div class="rl-row rl-bulk">
          {waitingEdits > 1 && <button onClick={() => manage(ids(waiting), 'accept')}>Accept {waitingEdits} edits</button>}
          {idle.length > 1 && <button onClick={() => manage(ids(idle), 'resolve')}>Resolve all</button>}
          {resolved.length > 0 && <button onClick={() => confirm(`Delete ${resolved.length} resolved thread${resolved.length === 1 ? '' : 's'}? Applied edits stay in the text.`) && manage(ids(resolved), 'delete')}>Delete resolved</button>}
        </div>
        {visible.map((thread) => (
          <ThreadCard key={thread.id} thread={thread} active={thread.id === active} otherFile={thread.file !== file} onFocus={() => focusThread(thread)} manage={(action) => manage([thread.id], action)} change={(edit) => changeEdit(thread, edit)} act={act} />
        ))}
        {!visible.length && <p class="rl-hint">{!threads.length ? 'Select a passage and comment on it, or let the AI review your recent changes.' : thisFile ? 'No threads to show on this file.' : 'Every thread is resolved.'}</p>}
      </aside>

      {!layout.hideTree && sash('tree', 'Width of the file list', Math.round)}
      {previewShown && sash('split', 'Editor and preview', (x) => {
        const left = editorHost.current!.getBoundingClientRect().left
        return (x - left) / (pdfHost.current!.parentElement!.getBoundingClientRect().right - left)
      })}
      {!layout.hideThreads && sash('threads', 'Width of the threads', (x) => Math.round(innerWidth - x))}
      {previewShown && showPdf && server.build.hasPdf && (
        <div class="rl-jump">
          <button onClick={() => showInPdf(editor.current!.cursorLine())} aria-label="Show the cursor's line in the PDF" title={`Show the cursor's line in the PDF (${MAC ? '⌘' : 'Ctrl+'}J)`}>→</button>
          <button onClick={() => { const spot = pdf.current!.spot(); if (spot) showInSource(spot.page, spot.x, spot.y) }} aria-label="Show the PDF's place in the source" title="Show the PDF's place in the source (or double-click the PDF)">←</button>
        </div>
      )}

      {(modal || server.merge.question) && (
        <Modal
          state={server.merge.question ? { kind: 'merge', question: server.merge.question } : modal}
          server={server}
          close={() => setModal(null)}
          show={setModal}
          files={files}
          scheme={scheme}
          setScheme={setScheme}
          act={act}
          say={say}
          refreshGit={refreshGit}
          open={(path, line) => act(() => openFile(path, (e) => line && e.revealLine(line)))}
          ask={async (path, line, text) => {
            if (!(await act(async () => { await openFile(path, (e) => line && e.revealLine(line)); return true }))) return
            const lines = editor.current!.text().split('\n')
            const pos = lines.slice(0, Math.max(line - 1, 0)).reduce((n, l) => n + l.length + 1, 0)
            // the thread sits on the error's line; with no line, on the whole file
            startThread({ quote: (line && lines[line - 1]?.trim()) ? lines[line - 1] : null, pos, text })
          }}
        />
      )}
      {menu && <Menu {...menu} close={() => setMenu(null)} />}
      {palette && <Palette commands={commands()} close={() => { setPalette(false); editor.current!.focus() }} />}
      {toast && (
        <div class={`rl-toast ${toast.error ? 'rl-error' : ''}`} role="status" onClick={() => setToast(null)}>
          {toast.text}{toast.action && <button onClick={toast.action.run}>{toast.action.label}</button>}
        </div>
      )}
    </div>
  )
}

/** Our own tooltip for every `title`, since the browser's waits about a second. While shown, the title moves to data-tip so the native one stays away. */
const tip = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'rl-tip', id: 'rl-tip', role: 'tooltip', hidden: true }))
let tipFor: HTMLElement | null = null
let tipTimer = 0
let tipClosedAt = 0
function hideTip() {
  clearTimeout(tipTimer)
  if (!tipFor) return
  if (!tipFor.hasAttribute('title')) tipFor.title = tipFor.dataset.tip!
  tipFor.removeAttribute('aria-describedby')
  tipFor = null
  if (!tip.hidden) tipClosedAt = Date.now()
  tip.hidden = true
}
function showTip(target: EventTarget | null) {
  if (!(target instanceof Element) || tipFor?.contains(target)) return
  hideTip()
  const el = target.closest<HTMLElement>('[title]')
  if (!el?.title) return
  tipFor = el
  el.dataset.tip = el.title
  el.removeAttribute('title')
  el.setAttribute('aria-describedby', tip.id)
  // moving from one tip to the next shows it at once
  tipTimer = window.setTimeout(() => {
    const r = el.getBoundingClientRect()
    tip.textContent = el.dataset.tip!
    tip.hidden = false
    const { offsetWidth: w, offsetHeight: h } = tip
    tip.style.left = `${Math.max(4, Math.min(r.left + r.width / 2 - w / 2, innerWidth - w - 4))}px`
    tip.style.top = `${r.bottom + 6 + h > innerHeight ? r.top - 6 - h : r.bottom + 6}px`
  }, Date.now() - tipClosedAt < 300 ? 0 : 150)
}
document.addEventListener('pointerover', (event) => showTip(event.target))
document.addEventListener('pointerout', (event) => { if (!tipFor?.contains(event.relatedTarget as Node)) hideTip() })
document.addEventListener('focusin', (event) => { if ((event.target as Element).matches(':focus-visible')) showTip(event.target) })
for (const type of ['focusout', 'pointerdown', 'keydown', 'scroll']) document.addEventListener(type, hideTip, true)

render(<App />, document.getElementById('app')!)
