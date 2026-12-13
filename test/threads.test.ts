import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { project, state, type Edit, type Thread } from '../server/store.ts'
import { applyEdit, corrections, comment, reply } from '../server/threads.ts'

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
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ message: arg('-p'), system: arg('--append-system-prompt'), resumed: a.includes('--resume') }) + '\\n')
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
