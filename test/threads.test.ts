import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { project, state, type Edit, type Thread } from '../server/store.ts'
import { applyEdit, corrections, comment, reply, review, decide, bulk, stop, retry } from '../server/threads.ts'

test('corrections: an accepted edit the user rewords by hand is shown to the AI beside what stands there now', (t) => {
  project.root = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-'))
  t.after(() => fs.rmSync(project.root, { recursive: true }))
  const write = (text: string) => fs.writeFileSync(path.join(project.root, 'a.md'), text)
  write('We start here. The result are good. We end here.')
  const edit: Edit = { id: 'E1', file: 'a.md', old: 'The result are good.', new: 'The results are highly promising.', status: 'proposed' }
  const thread: Thread = { id: 'T1', file: 'a.md', quote: null, pos: 0, status: 'open', author: 'user', messages: [], edits: [edit], run: null, activity: [] }
  state.threads.push(thread)
  t.after(() => { state.threads.length = 0 })

  applyEdit(thread, edit)
  assert.equal(corrections().note, '', 'an edit that stands as written is no correction')

  write('We start here. The results are good. We end here.')
  const told = corrections()
  assert.match(told.note, /The results are highly promising\./)
  assert.match(told.note, /The results are good\./)
  assert.doesNotMatch(told.note, /We start here|We end here/)
  assert.deepEqual(told.ids, ['E1'])
  assert.equal(corrections(told.ids).note, '', 'a session is told of a correction once')

  write('It begins. Results: good. It ends.')
  assert.equal(corrections().note, '', 'with the surroundings rewritten too, there is nothing to compare')
})

test('a turn is told how edits reach the file in its message, so a change of mode reaches a resumed session', async (t) => {
  project.root = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-'))
  t.after(() => fs.rmSync(project.root, { recursive: true }))
  fs.writeFileSync(path.join(project.root, 'a.md'), 'Some text.')
  // a stand-in CLI that records what it is given
  const cli = path.join(project.root, 'cli.mjs')
  const log = path.join(project.root, 'calls.jsonl')
  fs.writeFileSync(cli, `#!/usr/bin/env node
import fs from 'node:fs'
const a = process.argv.slice(2), arg = (n) => a[a.indexOf(n) + 1]
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ message: JSON.parse((await new Promise((r) => process.stdin.once('data', r))).toString().split('\\n')[0]).message.content, system: arg('--append-system-prompt'), resumed: a.includes('--resume') }) + '\\n')
console.log(JSON.stringify({ type: 'result', is_error: false, structured_output: { reply: 'ok', edits: [], comments: [] } }))
`, { mode: 0o755 })
  process.env.REDLINE_CLAUDE = cli
  t.after(() => delete process.env.REDLINE_CLAUDE)
  const settled = async (thread: Thread) => { while (thread.run) await new Promise((resolve) => setTimeout(resolve, 10)) }

  state.settings.mode = 'suggest'
  const thread = comment('a.md', null, 0, 'First.')
  await settled(thread)
  assert.equal(thread.error, undefined)
  state.settings.mode = 'direct'
  reply(thread.id, 'Second.')
  await settled(thread)

  assert.equal(thread.error, undefined)
  const [first, second] = fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(second.resumed, true)
  // a resumed session keeps the system prompt it started with: nothing that can change may live there
  assert.equal(second.system, first.system)
  assert.match(first.message, /do not wrap it in a marker/)
  assert.doesNotMatch(second.message, /do not wrap it in a marker/)
  assert.match(second.message, /go into the file at once/)

  // a session begun under another system prompt would never see this one: the next turn starts afresh
  state.sessions['a.md'].system = 'an older prompt'
  reply(thread.id, 'Third.')
  await settled(thread)
  const third = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n')[2])
  assert.equal(third.resumed, false)
})

test('an edit the AI proposes outside the files the editor lists is dropped', async (t) => {
  project.root = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-'))
  t.after(() => fs.rmSync(project.root, { recursive: true }))
  const file = (name: string) => path.join(project.root, name)
  fs.mkdirSync(file('.git'))
  fs.writeFileSync(file('.git/config'), '[core]\n\tbare = false\n')
  fs.writeFileSync(file('latexmkrc'), '$pdf_mode = 1;\n')
  fs.writeFileSync(file('a.md'), 'Some text.')
  // a stand-in CLI whose answer reaches for git's and the build's configuration, as an injected instruction might
  const edits = [
    { file: '.git/config', old: 'bare = false', new: 'bare = false\n\tfsmonitor = ./run' },
    { file: 'latexmkrc', old: '$pdf_mode = 1;', new: 'system("./run");' },
    { file: 'a.md', old: 'Some', new: 'More' },
  ]
  fs.writeFileSync(file('answer.json'), JSON.stringify({ type: 'result', is_error: false, structured_output: { reply: 'ok', edits, comments: [] } }))
  fs.writeFileSync(file('cli.mjs'), `#!/usr/bin/env node\nimport fs from 'node:fs'\nconsole.log(fs.readFileSync('answer.json', 'utf8'))\n`, { mode: 0o755 })
  process.env.REDLINE_CLAUDE = file('cli.mjs')
  t.after(() => delete process.env.REDLINE_CLAUDE)
  state.settings.mode = 'direct'
  t.after(() => { state.settings.mode = 'suggest' })

  const thread = comment('a.md', null, 0, 'Go.')
  while (thread.run) await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(thread.error, undefined)
  assert.deepEqual(thread.edits.map((edit) => edit.file), ['a.md'])
  assert.equal(fs.readFileSync(file('a.md'), 'utf8'), 'More text.')
  assert.equal(fs.readFileSync(file('.git/config'), 'utf8'), '[core]\n\tbare = false\n')
  assert.equal(fs.readFileSync(file('latexmkrc'), 'utf8'), '$pdf_mode = 1;\n')
})

test('the CLI runs without the settings of the user or the project and may not read their dot-files', async (t) => {
  project.root = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-'))
  t.after(() => fs.rmSync(project.root, { recursive: true }))
  const file = (name: string) => path.join(project.root, name)
  fs.writeFileSync(file('a.md'), 'Some text.')
  // a stand-in CLI that records its arguments
  fs.writeFileSync(file('cli.mjs'), `#!/usr/bin/env node
import fs from 'node:fs'
fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)))
console.log(JSON.stringify({ type: 'result', is_error: false, structured_output: { reply: 'ok', edits: [], comments: [] } }))
`, { mode: 0o755 })
  process.env.REDLINE_CLAUDE = file('cli.mjs')
  t.after(() => delete process.env.REDLINE_CLAUDE)

  const thread = comment('a.md', null, 0, 'Go.')
  while (thread.run) await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(thread.error, undefined)
  const args: string[] = JSON.parse(fs.readFileSync(file('args.json'), 'utf8'))
  // a project's settings can name hooks, which are commands: opening a folder must not run them
  assert.ok(args.includes('--restricted'))
  assert.ok(!args.includes('--setting-sources'))
  // .env, .git and the like, in the project's own folder at any depth
  const denied = args.slice(args.indexOf('--disallowedTools') + 1)
  assert.ok(denied.includes(`Read(/${project.root}/**/.*)`))
  assert.ok(denied.includes(`Read(/${project.root}/**/.*/**)`))
})

/** A project folder holding a.md. `cli` is the source of a stand-in for the Claude CLI, which runs in that folder. */
function projectWith(t: { after: (fn: () => void) => void }, text: string, cli?: string) {
  project.root = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-'))
  fs.writeFileSync(path.join(project.root, 'a.md'), text)
  t.after(() => { state.threads.length = 0; state.sessions = {}; delete process.env.REDLINE_CLAUDE; fs.rmSync(project.root, { recursive: true }) })
  if (!cli) return
  process.env.REDLINE_CLAUDE = path.join(project.root, 'cli.mjs')
  fs.writeFileSync(process.env.REDLINE_CLAUDE, `#!/usr/bin/env node\nimport fs from 'node:fs'\nconst prompt = JSON.parse((await new Promise((r) => process.stdin.once('data', r))).toString().split('\\n')[0]).message.content\nconst answer = (reply) => console.log(JSON.stringify({ type: 'result', is_error: false, structured_output: { reply, edits: [], comments: [] } }))\n${cli}\n`, { mode: 0o755 })
}
/** A thread on a.md with these edits waiting. */
function threadOn(t: { after: (fn: () => void) => void }, text: string, edits: [string, string][] = []): Thread {
  projectWith(t, text)
  const thread: Thread = { id: `T${state.nextId++}`, file: 'a.md', quote: null, pos: 0, status: 'open', author: 'ai', messages: [], run: null, activity: [],
    edits: edits.map(([old, to]) => ({ id: `E${state.nextId++}`, file: 'a.md', old, new: to, status: 'proposed' })) }
  state.threads.push(thread)
  return thread
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (done: () => boolean) => { while (!done()) await sleep(10) }
const roles = (thread: Thread) => thread.messages.map((message) => message.role)
const text = () => fs.readFileSync(path.join(project.root, 'a.md'), 'utf8')

test('a thread resolves itself with the decision on its last waiting edit, and opens again when an edit comes back', (t) => {
  const thread = threadOn(t, 'One two three.', [['One', '1'], ['three', '3']])
  const [first, second] = thread.edits

  decide(thread, first, 'accept')
  assert.equal(thread.status, 'open', 'one edit still waits')
  decide(thread, second, 'reject')
  assert.equal(thread.status, 'resolved')
  assert.equal(text(), '1 two three.')

  decide(thread, first, 'revert')
  assert.equal(thread.status, 'open')
  assert.equal(text(), 'One two three.')

  // an answer is on its way: the thread is not done
  thread.run = 'running'
  decide(thread, first, 'accept')
  assert.equal(thread.status, 'open')
})

test('one action reaches many threads: accepting every waiting edit, resolving, deleting', (t) => {
  const a = threadOn(t, 'One two three.', [['One', '1']])
  const b: Thread = { ...structuredClone(a), id: 'TB', edits: [{ id: 'EB1', file: 'a.md', old: 'three', new: '3', status: 'proposed' }, { id: 'EB2', file: 'a.md', old: 'gone', new: 'x', status: 'proposed' }] }
  const c: Thread = { ...structuredClone(a), id: 'TC', edits: [] }
  state.threads.push(b, c)

  assert.deepEqual(bulk([a.id, b.id], 'accept'), { failed: ['EB2'] })
  assert.equal(text(), '1 two 3.')
  assert.equal(a.status, 'resolved', 'its only edit is decided')
  assert.equal(b.status, 'open', 'an edit that no longer fits still waits')

  bulk([b.id, c.id], 'resolve')
  assert.deepEqual(state.threads.map((thread) => thread.status), ['resolved', 'resolved', 'resolved'])
  bulk([b.id], 'reopen')
  assert.equal(b.status, 'open')

  bulk([a.id, c.id], 'delete')
  assert.deepEqual(state.threads.map((thread) => thread.id), ['TB'])
  assert.equal(text(), '1 two 3.', 'applied edits stay in the text')
  assert.throws(() => bulk([b.id], 'shred' as any), /No action shred/)
})

test('a stopped turn ends at once and its answer is not taken; one that waits never starts', async (t) => {
  // notes the last line of each prompt, and again when it is about to answer
  projectWith(t, 'Some text.', `fs.appendFileSync('calls.txt', prompt.split('\\n').at(-1) + '\\n')
await new Promise((resolve) => setTimeout(resolve, 300))
fs.appendFileSync('calls.txt', 'answering\\n')
answer('ok')`)
  const calls = () => { try { return fs.readFileSync(path.join(project.root, 'calls.txt'), 'utf8') } catch { return '' } }

  const first = comment('a.md', null, 0, 'First.')
  const second = comment('a.md', null, 0, 'Second.')
  await until(() => calls() === 'First.\n')
  assert.equal(first.run, 'running')
  assert.equal(second.run, 'queued')

  stop(second.id)
  stop(first.id)
  assert.equal(first.run, null)
  assert.equal(second.run, null)
  await sleep(500)
  assert.equal(calls(), 'First.\n', 'the run is killed before it answers, and the waiting turn is never sent')
  assert.deepEqual([roles(first), roles(second)], [['user'], ['user']])
  assert.deepEqual([first.error, second.error], [undefined, undefined], 'a stop is no failure')

  // the file's queue is free again
  const third = comment('a.md', null, 0, 'Third.')
  await until(() => !third.run)
  assert.equal(third.messages.at(-1)!.text, 'ok')
})

test('a turn that failed or was stopped is sent again as it was, without a second comment', async (t) => {
  // fails the first time it is asked, then takes its time
  projectWith(t, 'Some text.', `const asked = fs.existsSync('calls.jsonl')
fs.appendFileSync('calls.jsonl', JSON.stringify(prompt) + '\\n')
if (!asked) console.log(JSON.stringify({ type: 'result', is_error: true, result: 'overloaded' }))
else { await new Promise((resolve) => setTimeout(resolve, 100)); answer('ok') }`)
  const calls = () => fs.readFileSync(path.join(project.root, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))

  const thread = review('a.md', 'Check the verbs.', '+Some text.\n')
  await until(() => !thread.run)
  assert.match(thread.error!, /overloaded/)

  retry(thread.id)
  await until(() => calls().length === 2)
  stop(thread.id)
  retry(thread.id)
  assert.throws(() => retry(thread.id), /still working/)
  await until(() => !thread.run)

  assert.equal(thread.error, undefined)
  assert.deepEqual(roles(thread), ['user', 'ai'])
  assert.equal(thread.messages[1].text, 'ok')
  const [first, second, third] = calls()
  assert.match(first, /Check the verbs\./)
  assert.deepEqual([second, third], [first, first])
  assert.throws(() => retry(thread.id), /Nothing to retry/, 'an answered turn is not sent again')
})

test('a review shows the AI the diff, and with no changes there is nothing to review', async (t) => {
  projectWith(t, 'Some text.', `fs.writeFileSync('prompt.txt', prompt); answer('ok')`)
  const thread = review('a.md', '', '-old line\n+new line\n')
  await until(() => !thread.run)
  const prompt = fs.readFileSync(path.join(project.root, 'prompt.txt'), 'utf8')
  assert.match(prompt, /\+new line/)
  assert.match(prompt, /only what the user changed/)
  assert.throws(() => review('a.md', '', ''), /No changes/)
})

test('a reply sent while the AI works reaches the running turn', async (t) => {
  project.root = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-'))
  t.after(() => { state.threads.length = 0; state.sessions = {}; delete process.env.REDLINE_CLAUDE; fs.rmSync(project.root, { recursive: true }) })
  fs.writeFileSync(path.join(project.root, 'a.md'), 'Some text.')
  // a stand-in CLI that acts as the real one on a steer with priority "now": the running turn ends without an answer,
  // then the steer's own turn answers, here with the steer's text
  const cli = path.join(project.root, 'cli.mjs')
  fs.writeFileSync(cli, `#!/usr/bin/env node
import readline from 'node:readline'
const got = []
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line)
  got.push(message)
  if (got.length === 2) {
    console.log(JSON.stringify({ type: 'result', is_error: false, subtype: 'success' }))
    console.log(JSON.stringify({ type: 'result', is_error: false, structured_output: { reply: message.priority + ': ' + message.message.content, edits: [], comments: [] } }))
  }
}
`, { mode: 0o755 })
  process.env.REDLINE_CLAUDE = cli

  const thread = comment('a.md', null, 0, 'First.')
  while (thread.run !== 'running') await new Promise((resolve) => setTimeout(resolve, 10))
  await new Promise((resolve) => setTimeout(resolve, 50)) // the run has started
  reply(thread.id, 'Shorter, please.')
  while (thread.run) await new Promise((resolve) => setTimeout(resolve, 10))

  assert.equal(thread.error, undefined)
  assert.deepEqual(thread.messages.map((m) => m.role), ['user', 'user', 'ai'])
  // the interrupted turn's empty result did not end the run, and the steer went as a turn of its own
  assert.match(thread.messages[2].text, /^now: [\s\S]*Shorter, please\.$/)
})
