#!/usr/bin/env node
// Record/replay stand-in for `claude` (set as REDLINE_CLAUDE), so retaking the README screenshots needs no new Claude calls.
// The first run of a prompt calls the real CLI and saves its output in cache/; later runs with the same prompt replay it.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

const args = process.argv.slice(2)
const dir = path.join(import.meta.dirname, 'cache')
const lines = readline.createInterface({ input: process.stdin })
const first = await new Promise((resolve) => lines.once('line', resolve))
// session ids and the demo folder's path differ per run; the prompt and the answer's schema decide the answer
const schema = args[args.indexOf('--json-schema') + 1] ?? ''
const key = createHash('sha256').update(first.replaceAll(process.cwd(), '<root>') + '\n' + schema).digest('hex').slice(0, 16)
const file = path.join(dir, key + '.jsonl')

if (fs.existsSync(file)) {
  // one event a second, so a recording shows the steps as a live run does
  for (const line of fs.readFileSync(file, 'utf8').replaceAll('<root>', process.cwd()).split('\n').filter(Boolean)) {
    process.stdout.write(line + '\n')
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  process.exit(0)
}
// The cache is public: keep only what Redline reads (tool calls and the result), with no local paths, ids or account data.
const scrub = (out) => out.split('\n').filter(Boolean).map((line) => JSON.parse(line)).flatMap((e) =>
  e.type === 'assistant' ? [{ type: 'assistant', message: { content: (e.message?.content ?? []).filter((b) => b.type === 'tool_use').map(({ type, name, input }) => ({ type, name, input })) } }]
  : e.type === 'result' ? [{ type: 'result', subtype: e.subtype, is_error: e.is_error, result: e.result, structured_output: e.structured_output }]
  : []).map((e) => JSON.stringify(e).replaceAll(process.cwd(), '<root>').replaceAll(os.homedir(), '~') + '\n').join('')
const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'inherit'] })
child.stdin.write(first + '\n')
lines.on('line', (line) => child.stdin.write(line + '\n'))
lines.on('close', () => child.stdin.end())
let out = ''
child.stdout.on('data', (chunk) => { out += chunk; process.stdout.write(chunk) })
child.on('close', (code) => {
  if (code === 0) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, scrub(out)) }
  process.exit(code ?? 1)
})
