import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { build, openProject, type Thread } from '../server/store.ts'
import { buildNote, edited } from '../server/threads.ts'
import { buildDir, tryBuild } from '../server/latex.ts'

test('buildNote: names the build files and says how the build went', () => {
  assert.equal(buildNote(null, null, null, null), '')

  Object.assign(build, { status: 'ok', errors: [], chapter: null })
  const ok = buildNote('/b/main.pdf', '/b/main.log', null, 7)
  assert.match(ok, /\/b\/main\.pdf/)
  assert.match(ok, /\/b\/main\.log/)
  assert.match(ok, /succeeded/)
  assert.match(ok, /page 7/)

  Object.assign(build, { status: 'failed', errors: [{ file: 'a.tex', line: 3, message: 'Undefined control sequence.' }], chapter: 'ch/one.tex' })
  const failed = buildNote('/b-one/main.pdf', '/b-one/main.log', '/b/main.pdf', null)
  assert.match(failed, /a\.tex:3: Undefined control sequence\./)
  assert.match(failed, /only ch\/one\.tex/)
  assert.match(failed, /\/b\/main\.pdf/)
  assert.doesNotMatch(failed, /succeeded|is on page/)

  // no PDF yet: the log alone
  assert.doesNotMatch(buildNote(null, '/b/main.log', null, null), /\.pdf/)
})

// needs TeX: skipped where latexmk is not installed
const hasTex = spawnSync('latexmk', ['-v']).status === 0

test('tryBuild: builds with edited copies and leaves the project alone', { skip: !hasTex }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'redline-test-')))
  fs.mkdirSync(path.join(root, 'sec'))
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{sec/a}\n\\input{./sec/c}\n\\end{document}\n')
  for (const file of ['sec/a.tex', 'sec/c.tex', 'unused.tex']) fs.writeFileSync(path.join(root, file), 'Fine.\n')
  openProject(root)
  const before = fs.readdirSync(root, { recursive: true }).sort()
  // stands for the whole build a test build takes its aux files from
  fs.mkdirSync(buildDir(), { recursive: true })
  try {
    assert.deepEqual(await tryBuild(new Map([['sec/a.tex', 'Still fine.\n']]), 't'), [])
    const errors = await tryBuild(new Map([['sec/a.tex', 'Line one.\nBroken \\nosuchmacro here.\n']]), 't')
    assert.equal(errors?.[0].file, 'sec/a.tex')
    assert.equal(errors?.[0].line, 2)
    assert.match(errors![0].message, /Undefined control sequence/)
    // read from the project despite the copy, and not read at all: the build says nothing about these
    assert.equal(await tryBuild(new Map([['sec/c.tex', 'Broken \\nosuchmacro here.\n']]), 't'), null)
    assert.equal(await tryBuild(new Map([['unused.tex', 'Broken \\nosuchmacro here.\n']]), 't'), null)

    assert.equal(fs.readFileSync(path.join(root, 'sec/a.tex'), 'utf8'), 'Fine.\n')
    assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before)
    assert.equal(fs.existsSync(`${buildDir()}-try-t`), false)
  } finally {
    fs.rmSync(buildDir(), { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('edited: the LaTeX files as they read with the edits that fit', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'redline-test-')))
  fs.writeFileSync(path.join(root, 'a.tex'), 'One two three.\n')
  fs.writeFileSync(path.join(root, 'notes.md'), 'One two three.\n')
  openProject(root)
  const thread = { file: 'a.tex', quote: null, pos: 0 } as Thread
  const files = edited(thread, {
    edits: [{ file: 'a.tex', old: 'two', new: '2' }, { file: 'a.tex', old: 'absent', new: 'x' }, { file: 'notes.md', old: 'two', new: '2' }, { file: '../outside.tex', old: 'a', new: 'b' }],
    comments: [{ edits: [{ file: 'a.tex', old: 'three', new: '3' }] }],
  })
  assert.deepEqual([...files], [['a.tex', 'One 2 3.\n']])
  fs.rmSync(root, { recursive: true, force: true })
})
