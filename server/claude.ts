// Headless Claude Code runs: read-only tools, structured output, a step of activity per tool call.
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

/** One thing the AI did: `tool` names the kind, `detail` what it was done to. */
export type Step = { tool?: string; label: string; detail?: string }

function describe(tool: string, input: Record<string, any>, cwd: string): Step {
  // a file outside the project (the LaTeX build) by its name alone
  const rel = (p: string) => (path.relative(cwd, p).startsWith('..') ? path.basename(p) : path.relative(cwd, p) || p)
  if (tool === 'Read') return { tool, label: 'Read', detail: `${rel(input.file_path ?? '')}${input.pages ? `, p. ${input.pages}` : ''}` }
  if (tool === 'Grep') return { tool, label: 'Search', detail: `"${input.pattern}"${input.path ? ` in ${rel(input.path)}` : ''}` }
  if (tool === 'Glob') return { tool, label: 'List', detail: input.pattern }
  if (tool === 'WebSearch') return { tool, label: 'Web search', detail: input.query }
  if (tool === 'WebFetch') return { tool, label: 'Fetch', detail: input.url }
  if (tool === 'StructuredOutput') return { tool, label: 'Writing the answer' }
  return { tool, label: tool }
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
  onActivity: (step: Step) => void
  /** ends the run, which then rejects */
  signal?: AbortSignal
}

/** A run in progress; `steer` stops what it is doing and hands it a message, false once it has answered. */
export type Run = Promise<any> & { steer: (text: string) => boolean }

// "now": the CLI ends the running turn and starts one for the message. Without it the message rides in on the next
// tool result, where the model rightly distrusts it as a possible injection. Not in the public docs (CLI 2.1.319).
const userMessage = (text: string, priority?: 'now') => JSON.stringify({ type: 'user', message: { role: 'user', content: text }, ...(priority && { priority }) }) + '\n'

export function runClaude(o: RunOptions): Run {
  const args = [
    // the prompt goes in on stdin, which stays open for messages sent while the run works
    '-p', '--input-format', 'stream-json',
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

  let input: NodeJS.WritableStream | null = null
  /** steers sent whose interrupted turn has not ended yet */
  let pending = 0
  const run = new Promise((resolve, reject) => {
    const child = spawn(process.env.REDLINE_CLAUDE ?? 'claude', args, { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], signal: o.signal })
    child.stdin.on('error', () => {}) // a CLI that exits early closes its end; 'close' reports the run
    child.stdin.write(userMessage(o.prompt))
    input = child.stdin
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
          o.onActivity(describe(block.name, block.input ?? {}, o.cwd))
        }
      } else if (event.type === 'result') {
        result = event
        // a turn a steer interrupted ends without an answer, and the steer's own turn follows: stdin stays open for it
        const answered = event.is_error || (event.structured_output ?? structured) !== undefined
        // shortcut: a steer sent after the answer was written but before its result is dropped; check `pending` here if users hit it
        if (!answered && pending > 0) pending--
        else {
          input?.end()
          input = null
        }
      }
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
      input = null
      if (buffer) read(buffer)
      if (!result) return reject(new Error(stderr.trim() || 'Claude stopped without an answer (timeout or crash)'))
      if (result.is_error) return reject(new Error([result.result, ...(result.errors ?? []), result.subtype].filter(Boolean).join(' · ') || 'Claude reported an error'))
      const output = result.structured_output ?? structured
      if (output === undefined) return reject(new Error('Claude answered without the structured output'))
      resolve(output)
    })
  }) as Run
  run.steer = (text) => {
    if (!input) return false
    pending++
    input.write(userMessage(text, 'now'))
    return true
  }
  return run
}
