import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { alignTable, isTable, parseCells, toTabular } from '../client/table.ts'
import { alignColumns, environmentsIn, selectionToTable, wrapInEnvironment } from '../client/tex.ts'
import { matching } from '../client/api.ts'

/** The text after a command; | marks the cursors before and after. */
const after = (command: any, text: string) => {
  const marks = [...text.matchAll(/\|/g)].map((m, i) => m.index - i)
  let state = EditorState.create({ doc: text.replaceAll('|', ''), selection: { anchor: marks[0], head: marks[1] ?? marks[0] }, extensions: EditorState.allowMultipleSelections.of(true) })
  const done = command({ get state() { return state }, dispatch: (spec: object) => { state = state.update(spec).state }, focus() {} })
  if (!done) return null
  return [...state.selection.ranges].reverse().reduce((doc, range) => doc.slice(0, range.head) + '|' + doc.slice(range.head), state.doc.toString())
}

test('parseCells: tabs, commas and semicolons, quoted cells, empty ones; a sentence is no table', () => {
  assert.deepEqual(parseCells('a\tb\r\n1\t\r\n'), [['a', 'b'], ['1', '']])
  assert.deepEqual(parseCells('a,"b, ""c""\nd"\n1,2'), [['a', 'b, "c" d'], ['1', '2']])
  assert.deepEqual(parseCells('a;b\n1,5;2'), [['a', 'b'], ['1,5', '2']])
  assert.equal(isTable(parseCells('One, two\nthree')), false)
  assert.equal(isTable(parseCells('')), false)
})

test('toTabular: LaTeX characters escaped, numbers to the right, columns lined up', () => {
  assert.equal(toTabular([['Name', 'Share'], ['R&D_x', '12.5%'], ['A\\B', '-3']]), String.raw`\begin{tabular}{lr}
	\hline
	Name               & Share  \\
	\hline
	R\&D\_x            & 12.5\% \\
	A\textbackslash{}B & -3     \\
	\hline
\end{tabular}`)
})

test('alignTable: escaped &, & in braces, row ends and lines it leaves alone', () => {
  assert.equal(alignTable('  a & bbb \\\\ \\hline\n  cc\\& d & \\x{e & f} \\\\[2pt]\n\\hline\n\\multicolumn{2}{c}{x} & y \\\\\n  last & z'),
    '  a      & bbb       \\\\ \\hline\n  cc\\& d & \\x{e & f} \\\\[2pt]\n\\hline\n\\multicolumn{2}{c}{x} & y \\\\\n  last   & z')
})

test('the table commands work where the cursor is, and only there', () => {
  assert.equal(after(alignColumns, 'x & y\n\\begin{align}\na &= |b \\\\\nccc &= d\n\\end{align}')?.replace('|', ''), 'x & y\n\\begin{align}\na   & = b \\\\\nccc & = d\n\\end{align}')
  assert.equal(after(alignColumns, 'x & |y'), null)
  assert.equal(after(selectionToTable, '|a,b\n1,2|'), '\\begin{tabular}{rr}\n\t\\hline\n\ta & b \\\\\n\t\\hline\n\t1 & 2 \\\\\n\t\\hline\n\\end{tabular}|')
  assert.equal(after(selectionToTable, '\\begin{tabular}{ll}\n|a,b|\n\\end{tabular}'), '\\begin{tabular}{ll}\na & b \\\\|\n\\end{tabular}')
  assert.equal(after(selectionToTable, '|just words|'), null)
})

test('environments: names in pairs, nested and with one left open; wrapping puts a cursor in both names', () => {
  assert.deepEqual(environmentsIn('\\begin{a}\\begin{b}\\begin{a}\\end{a}%\\end{a}\n\\end{a}').map(({ begin, end }) => [begin.from, end.from]), [[25, 32], [7, 48]])
  assert.equal(after(wrapInEnvironment, 'x\n  |one\ntwo\n|three'), 'x\n  \\begin{|}\n    one\n  two\n  \\end{|}\nthree')
})

test('matching: every word typed has to be there, the start of a word counts more', () => {
  const names = (query: string) => matching(['Hide the threads', 'Search in this file', 'New file…', 'Go to file…'].map((name) => ({ name, run() {} })), query).map((c) => c.name)
  assert.deepEqual(names('file go'), ['Go to file…'])
  assert.deepEqual(names('hi'), ['Hide the threads', 'Search in this file'])
  assert.deepEqual(names('').length, 4)
  assert.deepEqual(names('xyz'), [])
})
