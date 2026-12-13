// HTTP server on localhost: the browser client, the JSON API and a stream of state changes.
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { state, openProject, changed, onChange, publicState, readText, writeText, tree, EDITABLE } from './store.ts'
import * as threads from './threads.ts'
import * as latex from './latex.ts'
import * as git from './git.ts'

const DIST = path.join(import.meta.dirname, '..', 'dist')
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.map': 'application/json' }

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
  'PUT /api/settings': (settings) => {
    Object.assign(state.settings, settings)
    changed()
    if ('texRoot' in settings || 'precompilePreamble' in settings || 'chapterOnly' in settings) latex.scheduleBuild()
  },

  'POST /api/comment': ({ file, quote, pos, text }) => threads.comment(file, quote, pos, text).id,
  'POST /api/review': ({ file, quote, pos, instruction }) => threads.review(file, quote, pos, instruction).id,
  'POST /api/reply': ({ thread, text }) => threads.reply(thread, text),
  'POST /api/thread': ({ thread, status }) => {
    if (status === 'deleted') state.threads.splice(state.threads.indexOf(threads.find(thread).thread), 1)
    else threads.find(thread).thread.status = status
    changed()
  },
  'POST /api/edit': ({ thread: threadId, edit: editId, action }) => {
    const { thread, edit } = threads.find(threadId, editId)
    try {
      if (action === 'accept') threads.applyEdit(thread, edit)
      else if (action === 'revert') threads.revertEdit(edit)
      else if (action === 'reject') edit.status = 'rejected'
      else if (action === 'reopen') edit.status = 'proposed'
    } finally {
      changed()
    }
    return { at: edit.at }
  },
  'POST /api/accept-all': ({ thread: threadId }) => {
    const { thread } = threads.find(threadId)
    const failed: string[] = []
    for (const edit of thread.edits.filter((e) => e.status === 'proposed')) {
      try { threads.applyEdit(thread, edit) } catch { failed.push(edit.id) }
    }
    changed()
    return { failed }
  },

  'GET /api/tex-root': () => ({ root: latex.texRoot() }),
  'POST /api/focus': ({ file }) => latex.setFocus(file),
  'POST /api/pdf-to-source': ({ page, x, y }) => latex.pdfToSource(page, x, y),
  'POST /api/source-to-pdf': ({ file, line }) => latex.sourceToPdf(file, line),

  'GET /api/git/status': () => git.status(),
  // `prefix`: what turns a path of the diff into a project path
  'GET /api/git/diff': (_, q) => git.changes(q.get('from') ?? undefined).then((text) => ({ text, prefix: git.prefix() })),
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
    const pdf = latex.pdfPath()
    if (!pdf || !fs.existsSync(pdf)) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store' })
    fs.createReadStream(pdf).pipe(response)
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

  const SOURCES = /\.(tex|bib|sty|cls|md|markdown|txt|pdf|png|jpe?g|eps)$/i
  fs.watch(root, { recursive: true }, (_, name) => {
    if (!name || name.split(path.sep).some((part) => part.startsWith('.')) || !SOURCES.test(name)) return
    if (EDITABLE.test(name)) send('file', { path: name })
    if (!/\.(md|markdown|txt)$/i.test(name)) latex.scheduleBuild()
  })
  latex.scheduleBuild()

  const origin = `http://localhost:${port}`
  const server = http.createServer((request, response) => handle(request, response, origin).catch(() => response.writeHead(500).end()))
  server.listen(port, '127.0.0.1', () => {
    console.log(`Redline: ${root}\n${origin}`)
    if (open) execFile('open', [origin])
  })
}
