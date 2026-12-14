// Headless Claude Code runs: read-only tools, structured output, a line of activity per tool call.
import { spawn } from 'node:child_process'
import path from 'node:path'

const MAX_RUNNING = 3
const RUN_TIMEOUT_MS = 15 * 60 * 1000
export const READ_TOOLS = 'Read,Grep,Glob,WebSearch,WebFetch'

let running = 0
let queued = 0
const waiting: (() => void)[] = []
const lastOfKey = new Map<string, Promise<unknown>>()

export const load = () => ({ running, queued })

/** Runs `job` after earlier jobs with the same key, at most MAX_RUNNING at once. */
export function enqueue<T>(key: string, job: () => Promise<T>, onStart: () => void): Promise<T> {
  queued++
  const run = async () => {
    if (running >= MAX_RUNNING) await new Promise<void>((go) => waiting.push(go))
    running++
    queued--
    onStart()
    try {
      return await job()
    } finally {
      running--
      waiting.shift()?.()
    }
  }
  const result = (lastOfKey.get(key) ?? Promise.resolve()).then(run)
  lastOfKey.set(key, result.catch(() => {}))
  return result
}

function describe(tool: string, input: Record<string, any>, cwd: string): string | null {
  // a file outside the project (the LaTeX build) by its name alone
  const rel = (p: string) => (path.relative(cwd, p).startsWith('..') ? path.basename(p) : path.relative(cwd, p) || p)
  if (tool === 'Read') return `Reading ${rel(input.file_path ?? '')}${input.pages ? `, p. ${input.pages}` : ''}`
  if (tool === 'Grep') return `Searching files for "${input.pattern}"`
  if (tool === 'Glob') return `Listing ${input.pattern}`
  if (tool === 'WebSearch') return `Web search: ${input.query}`
  if (tool === 'WebFetch') return `Reading web page ${input.url}`
  if (tool === 'StructuredOutput') return 'Writing the answer'
  return `Using ${tool}`
}

export type RunOptions = {
  cwd: string
  /** folders outside `cwd` the tools may read */
  addDirs?: string[]
  prompt: string
  system: string
  schema: object
  tools: string
  model: string
  effort: string
  sessionId: string
  resume: boolean
  onActivity: (line: string) => void
  /** ends the run, which then rejects */
  signal?: AbortSignal
}

export function runClaude(o: RunOptions): Promise<any> {
  const args = [
    '-p', o.prompt,
    '--output-format', 'stream-json', '--verbose',
    '--tools', o.tools,
    '--permission-prompts', 'none',
    // no settings files, the user's or the project's: theirs can name hooks, which are commands, and plugins or MCP servers
    '--restricted', '--strict-mcp-config', '--disable-slash-commands',
    '--model', o.model, '--effort', o.effort,
    '--append-system-prompt', o.system,
    '--json-schema', JSON.stringify(o.schema),
    o.resume ? '--resume' : '--session-id', o.sessionId,
  ]
  // Dot-files and dot-folders (.env, .git, .ssh) are not read: an instruction planted in a web page or a source could
  // have the AI send them out through a web fetch. A rule is rooted at its folder, so each folder gets its own.
  // shortcut: a secret in an ordinarily named file stays readable; name more patterns here if a project keeps one
  args.push('--disallowedTools', ...[o.cwd, ...(o.addDirs ?? [])].flatMap((root) => [`Read(/${root}/**/.*)`, `Read(/${root}/**/.*/**)`]))
  // last: --add-dir takes every argument after it
  if (o.addDirs?.length) args.push('--add-dir', ...o.addDirs)

  return new Promise((resolve, reject) => {
    const child = spawn(process.env.REDLINE_CLAUDE ?? 'claude', args, { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], signal: o.signal })
    const timer = setTimeout(() => child.kill(), RUN_TIMEOUT_MS)
    let buffer = ''
    let stderr = ''
    let structured: any
    let result: any
    const read = (line: string) => {
      let event: any
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (event.type === 'assistant') {
        for (const block of event.message?.content ?? []) {
          if (block.type !== 'tool_use') continue
          if (block.name === 'StructuredOutput') structured = block.input
          const line = describe(block.name, block.input ?? {}, o.cwd)
          if (line) o.onActivity(line)
        }
      } else if (event.type === 'result') result = event
    }
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      const lines = buffer.split('\n')
      buffer = lines.pop()!
      lines.filter(Boolean).forEach(read)
    })
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', () => {
      clearTimeout(timer)
      if (buffer) read(buffer)
      if (!result) return reject(new Error(stderr.trim() || 'Claude stopped without an answer (timeout or crash)'))
      if (result.is_error) return reject(new Error([result.result, ...(result.errors ?? []), result.subtype].filter(Boolean).join(' · ') || 'Claude reported an error'))
      const output = result.structured_output ?? structured
      if (output === undefined) return reject(new Error('Claude answered without the structured output'))
      resolve(output)
    })
  })
}
