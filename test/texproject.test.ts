import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openProject, perFile, state } from '../server/store.ts'
import { addCitation, addImage, names, rename } from '../server/texproject.ts'

function project(files: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'redline-tex-')))
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }
  openProject(root)
  return (file: string) => fs.readFileSync(path.join(root, file), 'utf8')
}
const thread = (extra: object) => ({ id: 't', file: 'main.tex', quote: null, pos: 0, status: 'open', author: 'user', messages: [], edits: [], run: null, activity: [], ...extra }) as any

test('perFile computes again only for a file that changed', () => {
  project({ 'a.tex': 'one' })
  let runs = 0
  const count = perFile(() => ++runs)
  assert.deepEqual([count('a.tex'), count('a.tex')], [1, 1])
  project({ 'a.tex': 'another' })
  assert.equal(count('a.tex'), 2)
})

test('rename reaches every file and the threads, and refuses a name that is taken or not one', () => {
  const read = project({ 'main.tex': '\\documentclass{x}\\input{ch/one}\\ref{a}', 'ch/one.tex': '\\label{a}\\label{b}\\cite{a}', 'refs.bib': '@book{a, title={T}}' })
  state.threads = [thread({ quote: 'see \\ref{a}', edits: [{ id: 'e', file: 'main.tex', old: '\\ref{a}', new: 'x \\ref{a}', status: 'proposed' }] })]
  assert.throws(() => rename('label', 'a', 'b'), /already/)
  assert.throws(() => rename('label', 'a', 'x}y'), /cannot have/)
  assert.deepEqual(rename('label', 'a', 'sec:new'), { files: 2 })
  assert.equal(read('main.tex'), '\\documentclass{x}\\input{ch/one}\\ref{sec:new}')
  assert.equal(read('ch/one.tex'), '\\label{sec:new}\\label{b}\\cite{a}')
  assert.equal(read('refs.bib'), '@book{a, title={T}}')
  assert.deepEqual([state.threads[0].quote, state.threads[0].edits[0].old, state.threads[0].edits[0].new], ['see \\ref{sec:new}', '\\ref{sec:new}', 'x \\ref{sec:new}'])
  assert.deepEqual(names().refs, ['sec:new'])
  state.threads = []
})

test('addImage: into the figure folder, never over a file or out of the project', () => {
  const read = project({ 'doc/main.tex': '\\documentclass{x}\\graphicspath{{../../out/}{img/}}', 'doc/img/image.png': 'old' })
  const data = Buffer.from('new').toString('base64')
  assert.deepEqual(addImage('image.png', data), { path: 'img/image-2.png' })
  assert.deepEqual([read('doc/img/image.png'), read('doc/img/image-2.png')], ['old', 'new'])
  assert.deepEqual(addImage('../../My plot (1).PNG', data), { path: 'img/My-plot-1.png' })
  assert.throws(() => addImage('page.html', data), /LaTeX takes/)
})

test('addCitation: adds the entry doi.org sends, once', async () => {
  const read = project({ 'main.tex': '\\documentclass{x}\\bibliography{b}', 'a.bib': '', 'b.bib': '@book{Smith_2020, title={T}}' })
  const asked: string[] = []
  globalThis.fetch = (async (url: string) => { asked.push(url); return new Response('@article{Smith_2020, title={New}, DOI={10.1234/AbC} }') }) as any
  assert.deepEqual(await addCitation('https://doi.org/10.1234/abc.', 'main.tex'), { key: 'Smith_2020-2', file: 'b.bib', added: true })
  assert.equal(read('b.bib'), '@book{Smith_2020, title={T}}\n\n@article{Smith_2020-2,\n  title={New},\n  DOI={10.1234/AbC}\n}\n')
  assert.deepEqual(await addCitation('10.1234/abc', 'main.tex'), { key: 'Smith_2020-2', file: 'b.bib', added: false })
  assert.deepEqual(asked, ['https://doi.org/10.1234/abc'])
  await assert.rejects(addCitation('hello', 'main.tex'), /not a DOI/)
  // an old DOI with < and > in it, and a stray % that is no escape
  await addCitation('10.1002/(SICI)1097(1998)43:4<422::AID-JBM10>3.0.CO;2-1', 'main.tex')
  assert.equal(decodeURIComponent(asked.at(-1)!), 'https://doi.org/10.1002/(SICI)1097(1998)43:4<422::AID-JBM10>3.0.CO;2-1')
  await assert.rejects(addCitation('50%', 'main.tex'), /not a DOI/)
})
