import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { openProject, state } from '../server/store.ts'
import { texRoot } from '../server/latex.ts'
import { detect } from '../server/git.ts'
import { check, exportZip, made, markedPdf, outline, replace, search, undoReplace } from '../server/texproject.ts'

// needs TeX: skipped where latexmk is not installed
const skip = spawnSync('latexmk', ['-v']).status !== 0
const sh = (cwd: string, command: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(command, args, { cwd, encoding: 'utf8' })
  assert.equal(status, 0, stdout + stderr)
  return stdout
}
function project(files: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'redline-submit-')))
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }
  openProject(root)
  return root
}

test('replace: only the picked matches, nothing after a change, and undone as a whole', () => {
  const root = project({ 'a.tex': 'cat cat', 'b.md': 'a cat' })
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8')
  const query = { find: 'cat', replace: 'dog' }
  const { matches } = search(query)
  assert.deepEqual(matches.map((m) => `${m.file}:${m.from}`), ['a.tex:0', 'a.tex:4', 'b.md:2'])
  replace(query, [matches[1], matches[2]])
  assert.deepEqual([read('a.tex'), read('b.md')], ['cat dog', 'a dog'])
  assert.throws(() => replace(query, matches), /changed since the search/)
  assert.deepEqual([read('a.tex'), read('b.md')], ['cat dog', 'a dog'])
  undoReplace()
  assert.deepEqual([read('a.tex'), read('b.md')], ['cat cat', 'a cat'])
  assert.throws(undoReplace, /no replacement/)
  replace(query, matches)
  fs.appendFileSync(path.join(root, 'b.md'), '!')
  assert.throws(undoReplace, /b.md changed/)
  assert.equal(read('a.tex'), 'dog dog')
})

test('outline: the words written since the day began', () => {
  const root = project({ 'main.tex': '\\documentclass{article}\\begin{document}\\section{A}one two\\end{document}' })
  state.day = undefined
  assert.equal(outline().today, 0)
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{article}\\begin{document}\\section{A}one two three four\\end{document}')
  assert.equal(outline().today, 2)
  state.day!.date = '2000-01-01'
  assert.equal(outline().today, 0)
  // another document is not something written
  fs.writeFileSync(path.join(root, 'other.tex'), '\\documentclass{article}\\begin{document}one\\end{document}')
  state.settings.texRoot = 'other.tex'
  assert.equal(outline().today, 0)
  assert.equal(texRoot(), 'other.tex')
  fs.rmSync(path.join(root, 'other.tex'))
  assert.equal(texRoot(), 'main.tex', 'a deleted document is not waited for')
  state.settings.texRoot = ''
})

test('check, export and the marked-up PDF of a real document', { skip }, async () => {
  const root = project({
    'main.tex': '\\documentclass{article}\n\\usepackage{mine}\n\\begin{document}\n\\input{ch/one}\n\\bibliographystyle{plain}\\bibliography{refs}\n\\end{document}\n',
    'mine.sty': '\\newcommand{\\hi}{Hello}\n',
    'ch/one.tex': '\\hi\\ world \\cite{k}. % secret\n\\ref{nowhere} The the end.\n% TODO: finish\n\\begin{table}x\\caption{C}\\label{t}\\end{table}\n',
    'refs.bib': '@book{k, title={T}, author={A}, publisher={P}}\n',
    'unused.tex': 'not part of it',
  })
  sh(root, 'git', 'init', '-q')
  sh(root, 'git', 'add', '.')
  sh(root, 'git', '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first')
  await detect(root)

  const groups = Object.fromEntries((await check()).map((group) => [group.title, group.issues.map((issue) => `${issue.file}:${issue.line} ${issue.message}`)]))
  assert.deepEqual(groups, {
    'References and files': ['ch/one.tex:2 No \\label{nowhere} in the project'],
    'Figures and tables': ['ch/one.tex:4 The text never refers to this table (t)'],
    Bibliography: ['refs.bib:1 k has no year'],
    'To-dos left': ['ch/one.tex:3 finish'],
    Wording: ['ch/one.tex:2 “The” twice in a row'],
  })

  assert.deepEqual((await exportZip()).files, ['ch/one.tex', 'main.bbl', 'main.tex', 'mine.sty', 'refs.bib'])
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-unzip-'))
  sh(out, 'unzip', '-q', made.get('export')!)
  assert.doesNotMatch(fs.readFileSync(path.join(out, 'ch/one.tex'), 'utf8'), /secret|TODO/)
  sh(out, 'pdflatex', '-interaction=nonstopmode', '-halt-on-error', 'main.tex')

  // stands in for latexdiff: the new root with a note of the old one, on standard output
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-bin-'))
  fs.writeFileSync(path.join(bin, 'latexdiff'), '#!/bin/sh\n[ "$1" = --version ] && exit 0\nfor new; do old=$last; last=$new; done\n[ -f "$old" ] || exit 1\necho noise >&2\ncat "$last"\n', { mode: 0o755 })
  const before = process.env.PATH
  const [sha] = sh(root, 'git', 'log', '--format=%h').split('\n')
  try {
    process.env.PATH = `${bin}:${before}`
    await markedPdf(sha)
  } finally {
    process.env.PATH = before
  }
  assert.match(fs.readFileSync(made.get('marked')!, 'latin1'), /^%PDF/)
  await assert.rejects(markedPdf('--output=x'), /Not a commit id|latexdiff/)
})

test('export: a .bib file outside the folder of the document is refused, not written beside the export', { skip }, async () => {
  project({
    'doc/main.tex': '\\documentclass{article}\\begin{document}x\\iffalse\\bibliography{../refs}\\fi\\end{document}',
    'refs.bib': '@book{k, title={T}, author={A}, publisher={P}, year=2020}',
  })
  await assert.rejects(exportZip(), /refs\.bib is outside the folder of doc\/main\.tex/)
})

test('export: a link that leads out of the folder of the document is refused, one inside it is followed', { skip }, async () => {
  const root = project({ 'main.tex': '\\documentclass{article}\\begin{document}x\\iffalse\\bibliography{refs}\\fi\\end{document}', 'real.bib': '@book{k, title={T}}' })
  fs.symlinkSync('real.bib', path.join(root, 'refs.bib'))
  assert.deepEqual((await exportZip()).files, ['main.tex', 'refs.bib'])
  const secret = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'redline-secret-')), 'key')
  fs.writeFileSync(secret, 'private')
  fs.rmSync(path.join(root, 'refs.bib'))
  fs.symlinkSync(secret, path.join(root, 'refs.bib'))
  await assert.rejects(exportZip(), /refs\.bib/)
})
