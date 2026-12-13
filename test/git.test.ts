import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { project } from '../server/store.ts'
import { changes, draftMessage } from '../server/git.ts'
import { parseWordDiff } from '../server/text.ts'

/** A repository with a.md committed and then changed, and new.md never added. `dir` is its parent folder. */
function repo(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-git-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'repo')
  fs.mkdirSync(root)
  const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, encoding: 'utf8' })
  run('init', '-q')
  fs.writeFileSync(path.join(root, 'a.md'), 'one\n')
  run('add', 'a.md')
  run('commit', '-q', '-m', 'first')
  fs.writeFileSync(path.join(root, 'a.md'), 'two\n')
  fs.writeFileSync(path.join(root, 'new.md'), 'fresh\n')
  project.root = project.gitRoot = root
  return { dir, run }
}

test('changes: files never added to git are shown, and the index is left as it was', async (t) => {
  const { run } = repo(t)
  const parts = parseWordDiff(await changes())
  assert.deepEqual(parts.filter((p) => p.kind === 'file').map((p) => p.text), ['a.md', 'new.md'])
  assert.ok(parts.some((p) => p.kind === 'add' && p.text === 'fresh'))
  assert.equal(run('status', '--porcelain'), ' M a.md\n?? new.md\n')
})

test('draftMessage: the AI is shown what never-added files contain, and the index is left as it was', async (t) => {
  const { dir, run } = repo(t)
  // a stand-in for the CLI that answers with the prompt it was given
  const echo = path.join(dir, 'claude.mjs')
  fs.writeFileSync(echo, `#!/usr/bin/env node
const a = process.argv.slice(2)
console.log(JSON.stringify({ type: 'result', is_error: false, structured_output: { message: a[a.indexOf('-p') + 1] } }))
`, { mode: 0o755 })
  const before = process.env.REDLINE_CLAUDE
  process.env.REDLINE_CLAUDE = echo
  t.after(() => { if (before === undefined) delete process.env.REDLINE_CLAUDE; else process.env.REDLINE_CLAUDE = before })

  const prompt = await draftMessage(['a.md', 'new.md'])
  assert.match(prompt, /^\+two$/m)
  assert.match(prompt, /^\+fresh$/m)
  assert.equal(run('status', '--porcelain'), ' M a.md\n?? new.md\n')
})
