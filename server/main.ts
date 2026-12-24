// HTTP server on localhost: the browser client, the JSON API and a stream of state changes.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { state, openProject, changed, onChange, publicState, readText, writeText, tree, abs, project, EDITABLE } from './store.ts'
import * as threads from './threads.ts'
import * as latex from './latex.ts'
import * as git from './git.ts'
import * as kernel from './kernel.ts'
import { isNotebook, parse, serialize } from './notebook.ts'
import * as texproject from './texproject.ts'
import * as zotero from './zotero.ts'

const DIST = path.join(import.meta.dirname, '..', 'dist')
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.woff2': 'font/woff2' }

type Handler = (body: any, query: URLSearchParams) => unknown
const routes: Record<string, Handler> = {
  'GET /api/state': () => publicState(),
  'GET /api/tree': () => tree(),
  'GET /api/file': (_, q) => ({ text: readText(q.get('path')!) }),
  'PUT /api/file': ({ path: file, text }) => {
    if (!EDITABLE.test(file)) throw new Error('Not an editable file')
    if (readText(file) !== text) writeText(file, text)
    return {}
  },
  'POST /api/new-file': ({ path: file }) => {
    if (!EDITABLE.test(file)) throw new Error('Not an editable file type')
    if (fs.existsSync(abs(file))) throw new Error(`${file} already exists`)
    fs.mkdirSync(path.dirname(abs(file)), { recursive: true })
    fs.writeFileSync(abs(file), isNotebook(file) ? serialize(parse('')) : '', { flag: 'wx' })
  },
  'POST /api/rename': ({ from, to }) => {
    if (!EDITABLE.test(to)) throw new Error('Not an editable file type')
    if (fs.existsSync(abs(to))) throw new Error(`${to} already exists`)
    fs.mkdirSync(path.dirname(abs(to)), { recursive: true })
    fs.renameSync(abs(from), abs(to))
    // threads and their Claude session follow their file
    if (state.sessions[from]) { state.sessions[to] = state.sessions[from]; delete state.sessions[from] }
    for (const thread of state.threads) {
      if (thread.file === from) thread.file = to
      for (const edit of thread.edits) if (edit.file === from) edit.file = to
    }
    changed()
  },
  // the system's Trash, so a slip can be undone in Finder
  'POST /api/trash': ({ path: file }) => run('trash', [abs(file)]),
  'POST /api/reveal': ({ path: file }) => run('open', ['-R', abs(file)]),
  'POST /api/open-external': ({ path: file }) => run('open', [abs(file)]),
  'GET /api/root': () => ({ root: project.root }),
  'PUT /api/settings': (settings) => {
    Object.assign(state.settings, settings)
    changed()
    if ('texRoot' in settings || 'precompilePreamble' in settings || 'chapterOnly' in settings) latex.scheduleBuild()
  },

  'POST /api/comment': ({ file, quote, pos, text }) => threads.comment(file, quote, pos, text).id,
  'POST /api/review': async ({ file, instruction }) => threads.review(file, instruction, await git.fileChanges(file)).id,
  'POST /api/reply': ({ thread, text }) => threads.reply(thread, text),
  'POST /api/threads': ({ threads: ids, action }) => threads.bulk(ids, action),
  'POST /api/stop': ({ thread }) => threads.stop(thread),
  'POST /api/retry': ({ thread }) => threads.retry(thread),
  'POST /api/edit': ({ thread: threadId, edit: editId, action }) => {
    const { thread, edit } = threads.find(threadId, editId)
    try {
      threads.decide(thread, edit, action)
    } finally {
      changed()
    }
    return { at: edit.at }
  },

  'GET /api/tex-root': () => ({ root: latex.texRoot() }),
  'GET /api/tex/names': () => texproject.names(),
  'GET /api/tex/outline': () => texproject.outline(),
  'GET /api/tex/todos': () => texproject.todos(),
  'POST /api/tex/check': () => texproject.check(),
  'POST /api/tex/marked': ({ sha }) => texproject.markedPdf(sha),
  'POST /api/tex/export': () => texproject.exportZip(),
  'POST /api/tex/rename': ({ kind, from, to }) => texproject.rename(kind, from, to),
  'POST /api/tex/image': ({ name, data }) => texproject.addImage(name, data),
  'POST /api/tex/cite': ({ doi, file }) => texproject.addCitation(doi, file),
  'GET /api/zotero': () => zotero.library(),
  'POST /api/zotero/cite': ({ key }) => zotero.cite(key),
  'POST /api/focus': ({ file }) => latex.setFocus(file),
  'POST /api/build': () => latex.scheduleBuild(),
  'POST /api/pdf-to-source': ({ page, x, y }) => latex.pdfToSource(page, x, y),
  'POST /api/source-to-pdf': ({ file, line }) => latex.sourceToPdf(file, line),

  'POST /api/search': (query) => texproject.search(query),
  'POST /api/replace': ({ query, places }) => texproject.replace(query, places),
  'POST /api/replace/undo': () => texproject.undoReplace(),

  'GET /api/notebook': (_, q) => kernel.shown(q.get('path')!),
  // `cells`: indexes of the cells to run, all code cells without it
  'POST /api/notebook/run': ({ file, cells }) => kernel.run(file, cells),
  'POST /api/notebook/stop': ({ file, restart }) => kernel.stop(file, !!restart),

  'GET /api/git/status': () => git.status(),
  // `prefix`: what turns a path of the diff into a project path
  'GET /api/git/diff': (_, q) => git.changes(q.get('from') ?? undefined).then((text) => ({ text, prefix: git.prefix() })),
  'GET /api/git/commits': () => git.commits(),
  'GET /api/git/log': (_, q) => git.log(q.get('path')!),
  'GET /api/git/show': (_, q) => git.show(q.get('sha')!, q.get('path')!).then((text) => ({ text })),
  'GET /api/git/commitdiff': (_, q) => git.commitDiff(q.get('sha')!, q.get('path')!).then((text) => ({ text })),
  'GET /api/git/compare': (_, q) => git.compare(q.get('sha')!, q.get('path')!, q.get('file')!).then((text) => ({ text })),
  'POST /api/git/draft': ({ files }) => git.draftMessage(files).then((message) => ({ message })),
  'POST /api/git/land': ({ files, message, bump }) => git.land(files, message, bump),
  'POST /api/git/pull': () => git.pull(),
  'POST /api/git/answer': ({ answer }) => git.resolveMerge(answer),
  'POST /api/git/abort': () => git.abortMerge(),
}

// shortcut: macOS commands (open, trash); add xdg-open/gio for Linux if Redline runs there
const run = (command: string, args: string[]) =>
  new Promise<void>((resolve, reject) => execFile(command, args, (error) => (error ? reject(new Error(`${command} failed: ${error.message}`)) : resolve())))

const streams = new Set<http.ServerResponse>()
const send = (event: string, data: unknown) => { for (const stream of streams) stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) }

function readBody(request: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => { try { resolve(body ? JSON.parse(body) : {}) } catch (error) { reject(error) } })
  })
}

async function handle(request: http.IncomingMessage, response: http.ServerResponse, origin: string) {
  const url = new URL(request.url!, origin)
  // only this page may call the API: another site open in the browser must not reach local files
  if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)) {
    response.writeHead(403).end()
    return
  }
  if (url.pathname === '/api/events') {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    streams.add(response)
    request.on('close', () => streams.delete(response))
    response.write(`event: state\ndata: ${JSON.stringify(publicState())}\n\n`)
    return
  }
  if (url.pathname === '/api/pdf') {
    // ?whole: the download, which waits for a whole-document build when the preview shows one chapter
    // a GET from another site carries no Origin: only a request from this page may start a build
    const whole = url.searchParams.has('whole') && (request.headers['sec-fetch-site'] ?? 'same-origin') === 'same-origin'
    const pdf = whole ? await latex.wholePdf() : latex.pdfPath()
    if (!pdf || !fs.existsSync(pdf)) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' })
    fs.createReadStream(pdf).pipe(response)
    return
  }
  if (url.pathname === '/api/made') {
    // what an earlier request made for a download: the marked-up PDF or the export
    const file = texproject.made.get(url.searchParams.get('what') as 'marked' | 'export')
    if (!file || !fs.existsSync(file)) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'Content-Type': file.endsWith('.pdf') ? 'application/pdf' : 'application/zip', 'Cache-Control': 'no-store' })
    fs.createReadStream(file).pipe(response)
    return
  }
  if (url.pathname === '/api/raw') {
    // the bytes of a project file, for dragging it out of the tree to the desktop
    const file = abs(url.searchParams.get('path') ?? '')
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' })
    fs.createReadStream(file).pipe(response)
    return
  }
  const route = routes[`${request.method} ${url.pathname}`]
  if (route) {
    if (request.method !== 'GET' && !request.headers['content-type']?.startsWith('application/json')) { response.writeHead(415).end(); return }
    try {
      const result = await route(request.method === 'GET' ? {} : await readBody(request), url.searchParams)
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result ?? {}))
    } catch (error: any) {
      response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }))
    }
    return
  }
  const file = path.join(DIST, path.normalize(url.pathname === '/' ? 'index.html' : url.pathname))
  if (!file.startsWith(DIST) || !fs.existsSync(file)) { response.writeHead(404).end(); return }
  response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' })
  fs.createReadStream(file).pipe(response)
}

export async function start(folder: string, port: number, open: boolean) {
  const root = fs.realpathSync(path.resolve(folder))
  if (!fs.statSync(root).isDirectory()) throw new Error(`${root} is not a folder`)
  openProject(root)
  await git.detect(root)
  onChange(() => send('state', publicState()))

  const SOURCES = /\.(tex|bib|sty|cls|md|markdown|txt|ipynb|pdf|png|jpe?g|eps)$/i
  fs.watch(root, { recursive: true }, (_, name) => {
    if (!name || name.split(path.sep).some((part) => part.startsWith('.')) || !SOURCES.test(name)) return
    send('file', { path: name })
    if (!/\.(md|markdown|txt|ipynb)$/i.test(name)) latex.scheduleBuild()
  })
  latex.scheduleBuild()

  const origin = `http://localhost:${port}`
  const server = http.createServer((request, response) => handle(request, response, origin).catch(() => response.writeHead(500).end()))
  server.listen(port, '127.0.0.1', () => {
    console.log(`Redline: ${root}\n${origin}`)
    if (open) execFile('open', [origin])
  })
}
