import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { project } from '../server/store.ts'
import { changes, compare, draftMessage, fileChanges, log, pull, show } from '../server/git.ts'
import { parseWordDiff, reverseDiff } from '../server/text.ts'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' })

/** A repository with a.md committed and then changed, and new.md never added. `dir` is its parent folder. */
function repo(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-git-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const root = path.join(dir, 'repo')
  fs.mkdirSync(root)
  const run = (...args: string[]) => git(root, ...args)
  run('init', '-q')
  fs.writeFileSync(path.join(root, 'a.md'), 'one\n')
  run('add', 'a.md')
  run('commit', '-q', '-m', 'first')
  fs.writeFileSync(path.join(root, 'a.md'), 'two\n')
  fs.writeFileSync(path.join(root, 'new.md'), 'fresh\n')
  project.root = project.gitRoot = root
  return { dir, root, run }
}

/** Has the next AI runs done by `script`, a stand-in for the CLI. */
function claude(t: TestContext, file: string, script?: string) {
  if (script) fs.writeFileSync(file, `#!/usr/bin/env node\n${script}\n`, { mode: 0o755 })
  const before = process.env.REDLINE_CLAUDE
  process.env.REDLINE_CLAUDE = file
  t.after(() => { if (before === undefined) delete process.env.REDLINE_CLAUDE; else process.env.REDLINE_CLAUDE = before })
}

const filesIn = (diff: string) => parseWordDiff(diff).filter((p) => p.kind === 'file').map((p) => p.text)

test('changes: files never added to git are shown, and the index is left as it was', async (t) => {
  const { run } = repo(t)
  const parts = parseWordDiff(await changes())
  assert.deepEqual(parts.filter((p) => p.kind === 'file').map((p) => p.text), ['a.md', 'new.md'])
  assert.ok(parts.some((p) => p.kind === 'add' && p.text === 'fresh'))
  assert.equal(run('status', '--porcelain'), ' M a.md\n?? new.md\n')
})

test('changes: an edit made in the same second as the last commit, to the same length, is still shown', async (t) => {
  const { root, run } = repo(t)
  // git tells such a file from an unchanged one only by the index file being no newer than it; a second that old makes the case certain
  process.env.GIT_CONFIG_COUNT = '1'
  process.env.GIT_CONFIG_KEY_0 = 'core.trustctime'
  process.env.GIT_CONFIG_VALUE_0 = 'false'
  t.after(() => { for (const name of ['COUNT', 'KEY_0', 'VALUE_0']) delete process.env[`GIT_CONFIG_${name}`] })
  const then = new Date(Date.now() - 10_000)
  const file = path.join(root, 'a.md')
  fs.utimesSync(file, then, then)
  run('add', 'a.md')
  run('commit', '-q', '-m', 'second')
  fs.writeFileSync(file, 'six\n')
  for (const stale of [file, path.join(root, '.git', 'index')]) fs.utimesSync(stale, then, then)
  assert.deepEqual(filesIn(await changes()), ['a.md', 'new.md'])
})

test('draftMessage: the AI is shown the ticked files, also those never added, and the index is left as it was', async (t) => {
  const { dir, run } = repo(t)
  // answers with the prompt it was given
  claude(t, path.join(dir, 'claude.mjs'), `const a = process.argv.slice(2)
console.log(JSON.stringify({ type: 'result', is_error: false, structured_output: { message: JSON.parse((await new Promise((r) => process.stdin.once('data', r))).toString().split('\\n')[0]).message.content } }))`)

  const both = await draftMessage(['a.md', 'new.md'])
  assert.match(both, /^\+two$/m)
  assert.match(both, /^\+fresh$/m)
  const one = await draftMessage(['a.md'])
  assert.match(one, /^\+two$/m)
  assert.doesNotMatch(one, /fresh|new\.md/)
  assert.equal(run('status', '--porcelain'), ' M a.md\n?? new.md\n')
})

test('draftMessage: a run that fails is an error, not an empty message', async (t) => {
  const { dir } = repo(t)
  claude(t, path.join(dir, 'no-such-cli'))
  await assert.rejects(draftMessage(['a.md']), /could not write the commit message/)
})

test('log and compare: every commit of a file, and how an old version differs from the text now', async (t) => {
  const { root, run } = repo(t)
  run('commit', '-q', '-am', 'second')
  fs.writeFileSync(path.join(root, 'a.md'), 'three\n')
  const commits = await log('a.md')
  assert.deepEqual(commits.map((c) => [c.subject, c.path]), [['second', 'a.md'], ['first', 'a.md']])

  // restoring the first version would turn "three" back into "one"
  const diff = await compare(commits[1].sha, commits[1].path, 'a.md')
  const back = reverseDiff(parseWordDiff(diff))
  assert.deepEqual(back.filter((p) => p.kind === 'del' || p.kind === 'add').map((p) => `${p.kind}:${p.text}`), ['del:three', 'add:one'])
  assert.doesNotMatch(diff, /two/)
  await assert.rejects(async () => compare(commits[1].sha, commits[1].path, '../outside.md'), /Outside the project/)
})

test('pull: says where the branch stood before, so what came in can be shown', async (t) => {
  const { dir, run } = repo(t)
  git(dir, 'init', '-q', '--bare', 'origin.git')
  run('remote', 'add', 'origin', path.join(dir, 'origin.git'))
  run('push', '-q', '-u', 'origin', 'HEAD')
  git(dir, 'clone', '-q', 'origin.git', 'other')
  const other = path.join(dir, 'other')
  fs.writeFileSync(path.join(other, 'b.md'), 'from elsewhere\n')
  git(other, 'add', 'b.md')
  git(other, 'commit', '-q', '-m', 'elsewhere')
  git(other, 'push', '-q')

  const before = run('rev-parse', 'HEAD').trim()
  const result = await pull()
  assert.equal(result.from, before)
  assert.deepEqual(filesIn(await changes(result.from)), ['b.md'])
  // nothing new: nothing to show
  assert.equal((await pull()).from, undefined)
})

test('fileChanges: what one file changes against the last commit, also when never added, and nothing for an unchanged file', async (t) => {
  const { root, run } = repo(t)
  fs.writeFileSync(path.join(root, 'same.md'), 'same\n')
  run('add', 'same.md')
  run('commit', '-q', '-m', 'same')
  const a = await fileChanges('a.md')
  assert.match(a, /^-one$/m)
  assert.match(a, /^\+two$/m)
  assert.doesNotMatch(a, /fresh/)
  assert.match(await fileChanges('new.md'), /^\+fresh$/m)
  assert.equal(await fileChanges('same.md'), '')
  await assert.rejects(fileChanges('../outside.md'), /Outside the project/)
})

test('a notebook shows in diffs and in history as the text the editor shows, not as JSON', async (t) => {
  const { toText, parse } = await import('../server/notebook.ts')
  const cell = (source: string) => ({ cell_type: 'code', execution_count: 1, metadata: {}, outputs: [{ output_type: 'stream', name: 'stdout', text: 'BIGOUTPUT' }], source })
  const save = (cells: any[]) => fs.writeFileSync(path.join(project.root, 'n.ipynb'), JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 4 }))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-git-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  project.root = project.gitRoot = fs.realpathSync(dir)
  git(project.root, 'init', '-q')
  save([cell('x = 1')])
  git(project.root, 'add', '.')
  git(project.root, 'commit', '-qm', 'one')
  save([cell('x = 2')])

  const diff = await fileChanges('n.ipynb')
  assert.match(diff, /-x = 1\n\+x = 2/)
  assert.doesNotMatch(diff, /BIGOUTPUT|cell_type/)
  const sha = git(project.root, 'rev-parse', '--short', 'HEAD').trim()
  assert.equal(await show(sha, 'n.ipynb'), '# %% [code]\nx = 1\n')
  assert.match(await compare(sha, 'n.ipynb', 'n.ipynb'), /^-1\n\+2$/m)
  assert.equal(toText(parse(fs.readFileSync(path.join(project.root, 'n.ipynb'), 'utf8'))), '# %% [code]\nx = 2')
})
