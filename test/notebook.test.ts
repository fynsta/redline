import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parse, serialize, toText, fromText } from '../server/notebook.ts'

const code = (source: string | string[], extra = {}) => ({ cell_type: 'code', metadata: {}, source, execution_count: 1, outputs: [{ output_type: 'stream', name: 'stdout', text: 'hi\n' }], ...extra })
const markdown = (source: string | string[]) => ({ cell_type: 'markdown', metadata: {}, source })
const notebook = (cells: any[], minor = 5) => ({ cells, metadata: { kernelspec: { name: 'python3' } }, nbformat: 4, nbformat_minor: minor })

test('a notebook reads as its cells under one marker line each', () => {
  const text = toText(notebook([markdown(['# Title\n', 'Intro']), code('x = 1\nprint(x)')]))
  assert.equal(text, '# %% [markdown]\n# Title\nIntro\n# %% [code]\nx = 1\nprint(x)')
})

test('writing the text back unchanged changes nothing in the notebook', () => {
  const nb = notebook([markdown('a\n'), code(['x = 1\n', 'y = 2'], { id: 'c1' }), code('', { id: 'c2' })])
  const before = serialize(nb)
  assert.equal(serialize(fromText(toText(nb), nb)), before)
  assert.deepEqual(parse(before), nb)
})

test('an edited cell keeps its outputs and id; its source is saved as lines', () => {
  const nb = notebook([code('x = 1', { id: 'c1' }), code('y = 2', { id: 'c2' })])
  const after = fromText('# %% [code]\nx = 1\n# %% [code]\ny = 3\nz = 4', nb)
  assert.deepEqual(after.cells[1], { ...nb.cells[1], source: ['y = 3\n', 'z = 4'] })
  assert.equal(after.cells[0], nb.cells[0])
})

test('a cell added between two others starts empty of outputs and leaves theirs alone', () => {
  const nb = notebook([code('a', { id: 'c1' }), code('b', { id: 'c2' })])
  const after = fromText('# %% [code]\na\n# %% [code]\nnew\n# %% [markdown]\nnote\n# %% [code]\nb', nb)
  assert.deepEqual(after.cells.map((cell: any) => cell.id === undefined ? null : cell.outputs?.length ?? 'md'), [1, 0, 'md', 1])
  assert.equal(after.cells[3], nb.cells[1])
  assert.match(after.cells[1].id, /^[a-z0-9]{8}$/)
  assert.notEqual(after.cells[1].id, after.cells[2].id)
})

test('a removed cell takes its outputs with it', () => {
  const nb = notebook([code('a', { id: 'c1' }), code('b', { id: 'c2' }), code('c', { id: 'c3' })])
  assert.deepEqual(fromText('# %% [code]\na\n# %% [code]\nc', nb).cells.map((cell: any) => cell.id), ['c1', 'c3'])
})

test('a notebook older than format 4.5 gets no cell ids', () => {
  const after = fromText('# %% [code]\na\n# %% [code]\nb', notebook([code('a')], 4))
  assert.ok(!('id' in after.cells[1]))
})

test('an empty file is an empty notebook, and text before the first marker becomes a Markdown cell', () => {
  assert.equal(toText(parse('')), '')
  const after = fromText('Hello\n# %% [code]\n1 + 1', parse(''))
  assert.deepEqual(after.cells.map((cell: any) => [cell.cell_type, cell.source]), [['markdown', ['Hello']], ['code', ['1 + 1']]])
  assert.equal(after.nbformat, 4)
})

test('terminal output shows without colour codes, and a redrawn progress line in its last state', async () => {
  const { plain } = await import('../client/notebook.ts')
  assert.equal(plain('10%\r50%\r100%\n\x1b[31mdone\x1b[0m\r\n'), '100%\ndone\r\n')
})

test('a moved cell takes its outputs along, and a deleted one gets them back when it returns', () => {
  const out = (text: string) => [{ output_type: 'stream', name: 'stdout', text }]
  const nb = notebook([code('a', { id: 'c1', outputs: out('A') }), code('b', { id: 'c2', outputs: out('B') })])
  const swapped = fromText('# %% [code]\nb\n# %% [code]\na', nb)
  assert.deepEqual(swapped.cells.map((cell: any) => cell.id), ['c2', 'c1'])

  const attic: any[] = []
  const without = fromText('# %% [code]\nb', nb, attic)
  assert.deepEqual(attic, [nb.cells[0]])
  // an edit is no removal: the attic keeps the deleted cell and gains nothing
  const edited = fromText('# %% [code]\nb2', without, attic)
  assert.deepEqual(attic, [nb.cells[0]])
  const back = fromText('# %% [code]\na\n# %% [code]\nb2', edited, attic)
  assert.deepEqual(back.cells.map((cell: any) => [cell.id, cell.outputs[0].text]), [['c1', 'A'], ['c2', 'B']])
  assert.deepEqual(attic, [])
})

test('a code line that reads like a marker stays in its cell: it is shown with a backslash, which a save takes off again', () => {
  const nb = notebook([code('# %% [code]\nx = 1\n# %% [markdown]\\', { id: 'c1' })])
  const text = toText(nb)
  assert.equal(text, '# %% [code]\n# %% [code]\\\nx = 1\n# %% [markdown]\\\\')
  assert.equal(fromText(text, nb).cells[0], nb.cells[0])
})

test('giving ids: a notebook from before format 4.5 becomes one of 4.5, and one with ids is left alone', async () => {
  const { giveIds } = await import('../server/notebook.ts')
  const old = notebook([code('a'), code('b', { id: 'kept' })], 2)
  assert.equal(giveIds(old), true)
  assert.match(old.cells[0].id, /^[a-z0-9]{8}$/)
  assert.deepEqual([old.cells[1].id, old.nbformat_minor], ['kept', 5])
  assert.equal(giveIds(old), false)
})

test('a text cell renders Markdown with its LaTeX math, and leaves prices and code alone', async () => {
  const { render } = await import('../client/notebook.ts')
  const html = render('# Title\n\nEuler: $e^{i\\pi} + 1 = 0$ and *so on*.\n\n$$\n\\int_0^1 x_i \\, dx\n$$\n\n\\begin{align}\na &= b \\\\\nc &= d\n\\end{align}')
  assert.match(html, /<h1>Title<\/h1>/)
  assert.match(html, /<em>so on<\/em>/)
  assert.equal(html.match(/class="katex"/g)?.length, 3)
  assert.equal(html.match(/class="katex-display"/g)?.length, 2)
  assert.doesNotMatch(html, /katex-error|\$/)
  // the underscores of a formula are no emphasis
  assert.doesNotMatch(render('$a_1 + b_2$'), /<em>/)
  assert.doesNotMatch(render('It costs $5 and then $6.'), /katex/)
  assert.doesNotMatch(render('Run `echo $HOME $PATH` now'), /katex/)
  assert.doesNotMatch(render('a price of $5, and `$HOME`'), /katex/)
  // a formula KaTeX cannot read is shown as it stands, marked as an error
  assert.match(render('$\\notacommand{x}$'), /notacommand/)
})
