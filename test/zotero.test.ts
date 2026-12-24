import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { CompletionContext } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import { openProject } from '../server/store.ts'
import { texNames } from '../server/text.ts'
import { cite, library } from '../server/zotero.ts'
import { namesStale, texCompletions } from '../client/complete.ts'

// what Zotero's BibTeX export looks like: a field a line, and the path of an attached file
const EXPORT = `
@article{smith_deep_2020,
	title = {Deep {Things}},
	author = {Smith, Jane},
	year = {2020},
	file = {Full Text:/Users/someone/Zotero/storage/AB12/Smith - 2020.pdf:application/pdf},
}

@book{doe_old_1999,
	title = {Old},
	file = {Snapshot:/Users/someone/Zotero/storage/CD34/old.html:text/html}
}
`

test('Zotero: its library is read from the app, and a cited entry is copied into the project\'s .bib once', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'redline-zotero-')))
  t.after(() => fs.rmSync(root, { recursive: true }))
  fs.writeFileSync(path.join(root, 'main.tex'), '\\documentclass{x}\\bibliography{refs}')
  fs.writeFileSync(path.join(root, 'other.bib'), '')
  fs.writeFileSync(path.join(root, 'refs.bib'), '@book{mine, title={T}}\n')
  openProject(root)
  const read = () => fs.readFileSync(path.join(root, 'refs.bib'), 'utf8')

  // Zotero is not running: nothing to offer, and nothing to say to someone who may not use it
  process.env.REDLINE_ZOTERO = 'http://127.0.0.1:1'
  assert.deepEqual(await library(), { entries: [], hint: '' })

  let status = 403
  const asked: string[] = []
  const zotero = http.createServer((request, response) => {
    asked.push(request.url!)
    response.writeHead(status, { 'Content-Type': 'text/plain' }).end(status === 200 ? EXPORT : 'Local API is not enabled')
  })
  await new Promise<void>((resolve) => zotero.listen(0, '127.0.0.1', resolve))
  t.after(() => zotero.close())
  process.env.REDLINE_ZOTERO = `http://127.0.0.1:${(zotero.address() as { port: number }).port}`

  // it runs, but its setting keeps other applications out
  const off = await library()
  assert.deepEqual(off.entries, [])
  assert.match(off.hint, /Allow other applications/)
  await assert.rejects(cite('smith_deep_2020'), /Zotero has no entry smith_deep_2020/)

  status = 200
  assert.deepEqual(await library(), {
    entries: [{ key: 'smith_deep_2020', info: 'Smith, Jane (2020). Deep Things' }, { key: 'doe_old_1999', info: '. Old' }],
    hint: '',
  })
  assert.equal(asked.at(-1), '/api/users/0/items?format=bibtex')

  // into the .bib the document names, without the path of the attached file
  assert.deepEqual(await cite('smith_deep_2020'), { key: 'smith_deep_2020', file: 'refs.bib', added: true })
  assert.equal(read(), '@book{mine, title={T}}\n\n@article{smith_deep_2020,\n\ttitle = {Deep {Things}},\n\tauthor = {Smith, Jane},\n\tyear = {2020},\n}\n')
  assert.deepEqual(await cite('smith_deep_2020'), { key: 'smith_deep_2020', file: 'refs.bib', added: false })
  await cite('doe_old_1999')
  assert.equal(read().split('\n\n')[2], '@book{doe_old_1999,\n\ttitle = {Old}\n}\n')
  await assert.rejects(cite('nobody_1900'), /Zotero has no entry nobody_1900/)
})

test('\\cite completion offers Zotero\'s entries beside the project\'s own, and says what keeps them away', async () => {
  let zotero: object = { entries: [{ key: 'mine', info: 'In both' }, { key: 'smith_deep_2020', info: 'Smith (2020). Deep Things' }], hint: '' }
  const posted: string[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posted.push(`${url} ${init.body}`)
    return Response.json(url === '/api/zotero' ? zotero : url === '/api/tex/names' ? { ...texNames([]), keys: [{ name: 'mine', file: 'refs.bib', line: 1, info: '' }] } : {})
  }) as any
  const doc = 'See \\cite{'
  const complete = async () => (await texCompletions(new CompletionContext(EditorState.create({ doc }), doc.length, true)))!.options
  namesStale()

  const options = await complete()
  assert.deepEqual(options.map((option) => [option.label, option.detail]), [['mine', undefined], ['smith_deep_2020', 'Zotero']])
  // picking one writes its key and has the server copy the entry
  let state = EditorState.create({ doc })
  const view = { get state() { return state }, dispatch: (spec: object) => { state = state.update(spec).state } }
  ;(options[1].apply as Function)(view, options[1], doc.length, doc.length)
  assert.equal(state.doc.toString(), 'See \\cite{smith_deep_2020')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(posted, ['/api/zotero/cite {"key":"smith_deep_2020"}'])

  zotero = { entries: [], hint: 'Zotero: do this' }
  assert.deepEqual((await complete()).map((option) => option.label), ['mine', 'Zotero: do this'])
})
