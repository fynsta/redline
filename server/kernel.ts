// Runs a notebook's code cells: one `jupyter server` for the project, one kernel for each notebook.
// Outputs go into the .ipynb as they arrive; the browser follows the file.
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { abs, project } from './store.ts'
import { parse, serialize, sourceOf } from './notebook.ts'

const FLUSH_MS = 500
const START_TIMEOUT_MS = 30_000
const NO_JUPYTER = "Jupyter did not start. Running cells needs `jupyter server` and a kernel (pip install jupyter-server ipykernel), on the PATH or in the project's .venv."

/** One execution of a cell; `cell` is its id, or its index in a notebook without ids. */
type Run = { file: string; cell: string | number; outputs: any[]; count: number | null; timer?: NodeJS.Timeout; clear?: boolean }
type Kernel = { id: string; socket: WebSocket; runs: Map<string, Run> }

let server: Promise<{ url: string; token: string }> | null = null
const kernels = new Map<string, Promise<Kernel>>()
/** Runs that are waiting or working. */
const busy = new Set<Run>()

// shortcut: a notebook without cell ids (format before 4.5) is addressed by index, so a cell added above a running one misplaces its output; give such notebooks ids if that bites
const key = (cell: any, index: number): string | number => cell.id ?? index
const read = (file: string) => parse(fs.readFileSync(abs(file), 'utf8'))

/** Writes what the runs have so far into their cells. */
function save(file: string, runs: Run[]) {
  for (const run of runs) { clearTimeout(run.timer); run.timer = undefined }
  try {
    const notebook = read(file)
    for (const run of runs) {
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

function receive(runs: Map<string, Run>, message: any) {
  const id = message.parent_header?.msg_id
  const run = runs.get(id)
  if (!run) return
  const { msg_type: type, content } = message
  const add = (output: any) => {
    if (run.clear) run.outputs = []
    run.clear = false
    run.outputs.push(output)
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
  // shortcut: update_display_data (a display changed in place, as some progress bars do) is ignored; the first version stays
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
      const runs = new Map<string, Run>()
      await new Promise((resolve, reject) => {
        socket.onopen = resolve
        socket.onerror = () => reject(new Error('No connection to the kernel'))
      })
      socket.onmessage = (event) => receive(runs, JSON.parse(event.data))
      socket.onclose = () => {
        if (kernels.get(file) === kernel) kernels.delete(file)
        for (const run of runs.values()) finish(run)
        runs.clear()
      }
      return { id, socket, runs }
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
      source: sourceOf(cell),
      count: cell.execution_count ?? null,
      outputs: cell.outputs ?? [],
      busy: [...busy].some((run) => run.file === file && run.cell === key(cell, index)),
    })),
  }
}

/** Sends code cells to the notebook's kernel, starting it if needed: the cells at `indexes`, or all. Returns once they are queued. */
export async function run(file: string, indexes?: number[]) {
  const waiting = new Set([...busy].filter((run) => run.file === file).map((run) => run.cell))
  const started = read(file).cells.flatMap((cell: any, index: number) => {
    if (cell.cell_type !== 'code' || !sourceOf(cell).trim() || (indexes && !indexes.includes(index)) || waiting.has(key(cell, index))) return []
    return [{ run: { file, cell: key(cell, index), outputs: [], count: null } as Run, code: sourceOf(cell) }]
  }) as { run: Run; code: string }[]
  if (!started.length) return
  const runs = started.map(({ run }) => run)
  for (const run of runs) busy.add(run)
  save(file, runs)
  try {
    const kernel = await kernelFor(file)
    const session = randomUUID()
    for (const { run, code } of started) {
      const id = randomUUID()
      kernel.runs.set(id, run)
      kernel.socket.send(JSON.stringify({
        channel: 'shell',
        header: { msg_id: id, msg_type: 'execute_request', session, username: 'redline', version: '5.3', date: new Date().toISOString() },
        parent_header: {},
        metadata: {},
        // stop_on_error: after a cell fails, the ones queued behind it are skipped
        content: { code, silent: false, store_history: true, user_expressions: {}, allow_stdin: false, stop_on_error: true },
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
