// Runs a notebook's code cells: one `jupyter server` for the project, one kernel for each notebook.
// Outputs go into the .ipynb as they arrive; the browser follows the file.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { abs, project } from './store.ts'
import { parse, serialize, shownSource, sourceOf } from './notebook.ts'

const FLUSH_MS = 500
const START_TIMEOUT_MS = 30_000
const NO_JUPYTER = "Jupyter did not start. Running cells needs `jupyter server` and a kernel (pip install jupyter-server ipykernel), on the PATH or in the project's .venv."

/** One execution of a cell; `cell` is its id, or in a notebook without ids its index, which follows the cell by its `code`. */
type Run = { file: string; cell: string | number; code: string; outputs: any[]; count: number | null; timer?: NodeJS.Timeout; clear?: boolean }
/** `displays`: the outputs a later message may change in place, by their display id. */
type Kernel = { id: string; socket: WebSocket; runs: Map<string, Run>; displays: Map<string, { run: Run; output: any }> }

let server: Promise<{ url: string; token: string }> | null = null
const kernels = new Map<string, Promise<Kernel>>()
/** Runs that are waiting or working. */
const busy = new Set<Run>()

const key = (cell: any, index: number): string | number => cell.id ?? index
const read = (file: string) => parse(fs.readFileSync(abs(file), 'utf8'))

/** Writes what the runs have so far into their cells. */
function save(file: string, runs: Run[]) {
  for (const run of runs) { clearTimeout(run.timer); run.timer = undefined }
  try {
    const notebook = read(file)
    for (const run of runs) {
      // a notebook without ids (format before 4.5): a cell added or removed above has moved this one, which is found again by its code
      if (typeof run.cell === 'number' && sourceOf(notebook.cells[run.cell] ?? {}) !== run.code) {
        const from = run.cell
        // of cells with the same code, the nearest
        const moved = notebook.cells.flatMap((cell: any, index: number) => (cell.cell_type === 'code' && sourceOf(cell) === run.code ? [index] : [])).sort((a: number, b: number) => Math.abs(a - from) - Math.abs(b - from))[0]
        if (moved !== undefined) run.cell = moved
      }
      const cell = notebook.cells.find((cell: any, index: number) => key(cell, index) === run.cell)
      if (cell?.cell_type === 'code') Object.assign(cell, { outputs: run.outputs, execution_count: run.count })
    }
    fs.writeFileSync(abs(file), serialize(notebook))
  } catch { /* the notebook was renamed or deleted under the run: its output is dropped */ }
}
function finish(run: Run) {
  busy.delete(run)
  save(run.file, [run])
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer().on('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo
      probe.close(() => resolve(port))
    })
  })

function jupyter() {
  return (server ??= (async () => {
    const local = path.join(project.root, '.venv', 'bin', 'jupyter')
    const command = process.env.REDLINE_JUPYTER ?? (fs.existsSync(local) ? local : 'jupyter')
    const token = randomBytes(24).toString('hex')
    const url = `http://127.0.0.1:${await freePort()}`
    // the token goes by the environment: arguments show in `ps`
    const child = spawn(command, ['server', '-y', '--no-browser', `--port=${new URL(url).port}`, '--ServerApp.port_retries=0', `--ServerApp.root_dir=${project.root}`], { env: { ...process.env, JUPYTER_TOKEN: token }, stdio: 'ignore' })
    let gone = false
    const stopped = new Promise<never>((_, reject) => {
      const end = () => { gone = true; server = null; kernels.clear(); reject(new Error(NO_JUPYTER)) }
      child.on('error', end).on('exit', end)
    })
    process.on('exit', () => child.kill())
    // a signal ends Node without 'exit'; Jupyter and its kernels must not outlive Redline
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => process.exit())
    const timeout = setTimeout(() => child.kill(), START_TIMEOUT_MS)
    const up = async () => {
      while (!gone) {
        if (await fetch(`${url}/api/status`, { headers: { Authorization: `token ${token}` } }).then((response) => response.ok, () => false)) return
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
    await Promise.race([up(), stopped]).finally(() => clearTimeout(timeout))
    return { url, token }
  })())
}

async function call(method: string, pathname: string, body?: unknown) {
  const { url, token } = await jupyter()
  const response = await fetch(url + pathname, { method, headers: { Authorization: `token ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  if (!response.ok) throw new Error(`Jupyter: ${(await response.json().catch(() => ({}))).message ?? response.statusText}`)
  return response.status === 204 ? null : response.json()
}

function receive({ runs, displays }: Kernel, message: any) {
  const id = message.parent_header?.msg_id
  const run = runs.get(id)
  if (!run) return
  const { msg_type: type, content } = message
  const add = (output: any) => {
    if (run.clear) run.outputs = []
    run.clear = false
    run.outputs.push(output)
    if (content.transient?.display_id) displays.set(content.transient.display_id, { run, output })
  }
  if (type === 'stream') {
    const last = run.clear ? undefined : run.outputs.at(-1)
    if (last?.output_type === 'stream' && last.name === content.name) last.text += content.text
    else add({ output_type: 'stream', name: content.name, text: content.text })
  } else if (type === 'display_data') add({ output_type: type, data: content.data, metadata: content.metadata })
  else if (type === 'execute_result') add({ output_type: type, data: content.data, metadata: content.metadata, execution_count: content.execution_count })
  else if (type === 'error') add({ output_type: type, ename: content.ename, evalue: content.evalue, traceback: content.traceback })
  // `wait`: the old output stays until the next one replaces it
  else if (type === 'clear_output') { if (content.wait) run.clear = true; else run.outputs = [] }
  else if (type === 'execute_input' || type === 'execute_reply') run.count = content.execution_count ?? run.count
  // a display changed in place, as a progress bar: it may belong to a cell that ran earlier
  else if (type === 'update_display_data') {
    const shown = displays.get(content.transient?.display_id)
    if (shown) {
      Object.assign(shown.output, { data: content.data, metadata: content.metadata })
      shown.run.timer ??= setTimeout(() => save(shown.run.file, [shown.run]), FLUSH_MS)
    }
  }
  // a cell skipped because one before it failed is answered 'aborted', with no work to wait for
  if ((type === 'status' && content.execution_state === 'idle') || (type === 'execute_reply' && content.status === 'aborted')) {
    runs.delete(id)
    finish(run)
  } else run.timer ??= setTimeout(() => save(run.file, [run]), FLUSH_MS)
}

function kernelFor(file: string) {
  let kernel = kernels.get(file)
  if (!kernel) {
    kernel = (async () => {
      // `path`: the kernel works in the notebook's folder
      const { id } = await call('POST', '/api/kernels', { name: read(file).metadata?.kernelspec?.name, path: file })
      const { url, token } = await jupyter()
      const socket = new WebSocket(`${url.replace('http', 'ws')}/api/kernels/${id}/channels?token=${token}`)
      const live: Kernel = { id, socket, runs: new Map(), displays: new Map() }
      await new Promise((resolve, reject) => {
        socket.onopen = resolve
        socket.onerror = () => reject(new Error('No connection to the kernel'))
      })
      socket.onmessage = (event) => receive(live, JSON.parse(event.data))
      socket.onclose = () => {
        if (kernels.get(file) === kernel) kernels.delete(file)
        for (const run of live.runs.values()) finish(run)
        live.runs.clear()
      }
      return live
    })()
    kernels.set(file, kernel)
    kernel.catch(() => kernels.get(file) === kernel && kernels.delete(file))
  }
  return kernel
}

/** What the editor shows of a notebook besides its text: each cell's outputs, and the language of its code. */
export function shown(file: string) {
  const notebook = read(file)
  return {
    language: notebook.metadata?.language_info?.name ?? notebook.metadata?.kernelspec?.language ?? 'python',
    cells: notebook.cells.map((cell: any, index: number) => ({
      type: cell.cell_type,
      source: shownSource(cell),
      count: cell.execution_count ?? null,
      outputs: cell.outputs ?? [],
      busy: [...busy].some((run) => run.file === file && run.cell === key(cell, index)),
    })),
  }
}

/** Sends code cells to the notebook's kernel, starting it if needed: the cells at `indexes`, or all. Returns once they are queued. */
export async function run(file: string, indexes?: number[]) {
  const waiting = new Set([...busy].filter((run) => run.file === file).map((run) => run.cell))
  const runs = read(file).cells.flatMap((cell: any, index: number) => {
    if (cell.cell_type !== 'code' || !sourceOf(cell).trim() || (indexes && !indexes.includes(index)) || waiting.has(key(cell, index))) return []
    return [{ file, cell: key(cell, index), code: sourceOf(cell), outputs: [], count: null }]
  }) as Run[]
  if (!runs.length) return
  for (const run of runs) busy.add(run)
  save(file, runs)
  try {
    const kernel = await kernelFor(file)
    const session = randomUUID()
    for (const run of runs) {
      const id = randomUUID()
      kernel.runs.set(id, run)
      // a display of the cell's last run is gone with its outputs
      for (const [display, shown] of kernel.displays) if (shown.run.cell === run.cell) kernel.displays.delete(display)
      kernel.socket.send(JSON.stringify({
        channel: 'shell',
        header: { msg_id: id, msg_type: 'execute_request', session, username: 'redline', version: '5.3', date: new Date().toISOString() },
        parent_header: {},
        metadata: {},
        // stop_on_error: after a cell fails, the ones queued behind it are skipped
        content: { code: run.code, silent: false, store_history: true, user_expressions: {}, allow_stdin: false, stop_on_error: true },
        buffers: [],
      }))
    }
  } catch (error) {
    for (const run of runs) busy.delete(run)
    save(file, runs)
    throw error
  }
}

/** Interrupts the cell that is running; with `restart` ends the kernel, so the next run starts a fresh one. */
export async function stop(file: string, restart: boolean) {
  const kernel = await kernels.get(file)?.catch(() => undefined)
  if (!kernel) return
  if (!restart) return call('POST', `/api/kernels/${kernel.id}/interrupt`)
  kernel.socket.close()
  await call('DELETE', `/api/kernels/${kernel.id}`)
}
