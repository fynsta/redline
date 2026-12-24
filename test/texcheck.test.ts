import { test } from 'node:test'
import assert from 'node:assert/strict'
import { thinEntries, todosIn, unmentioned, wording } from '../server/texcheck.ts'

const says = (...texts: string[]) => wording(texts.map((text, i) => ({ file: `${i + 1}.tex`, text }))).map(({ file, line, message }) => `${file}:${line} ${message}`)

test('todosIn: \\todo and comments that start with TODO, in order; not a \\todo commented out', () => {
  assert.deepEqual(todosIn('a % TODO: fix  this\n\\todo[inline]{see \\cite{x}\n again}\n%\\todo{no}\n% todos are fine\n50\\% TODO\n%% FIXME'), [
    { line: 1, text: 'fix this' }, { line: 2, text: 'see \\cite{x} again' }, { line: 7, text: 'To do' },
  ])
})

test('wording: doubled words, across a line break too; not where math or a command stands between', () => {
  assert.deepEqual(says('It is the the case.\nWe saw The\nthe end, and that that is $x$ is \\emph{a} a. A new new-found word.\n\nword\n\nword'), ['1.tex:1 “the” twice in a row', '1.tex:2 “The” twice in a row'])
})

test('wording: one word in two spellings is reported where the rarer one is; grammar is not', () => {
  assert.deepEqual(says('A dataset and a dataset.', 'The data set. A data-set.'), ['2.tex:1 “data-set” here, “dataset” 2 times elsewhere', '2.tex:1 “data set” here, “dataset” 2 times elsewhere'])
  assert.deepEqual(says('We analyse colour organisation, analyse colour, organisation.', 'Analyze color organization.').length, 3)
  assert.deepEqual(says('A well-known fact is well known. Maybe it may be four times for our hours.'), [])
})

test('wording: an acronym used before it is explained, and only then', () => {
  assert.deepEqual(says('The CNN is good. The GPU is not explained.', 'A convolutional neural network (CNN) and an RNN (recurrent neural network). Two RNNs.'), ['1.tex:1 CNN is used here before it is explained in 2.tex:1'])
})

test('unmentioned: figures and tables no reference names, or none can', () => {
  const text = '\\begin{figure}\\label{a}\\end{figure}\n\\begin{table*}\\label{b}\\end{table*}\n%\\begin{figure}\\end{figure}\n\\begin{figure}[h]\\end{figure}'
  assert.deepEqual(unmentioned('m.tex', text, ['a']).map(({ line, message }) => `${line} ${message}`), ['2 The text never refers to this table (b)', '4 This figure has no \\label, so the text cannot refer to it'])
})

test('thinEntries: cited entries without author, title or year', () => {
  const bib = '@book{a, title={T}, editor={E}, date={2020}}\n@misc{b, title={T}}\n@book{c, title={T}}\n@inbook{d, crossref={a}}'
  assert.deepEqual(thinEntries('r.bib', bib, ['a', 'b', 'd']), [{ file: 'r.bib', line: 2, message: 'b has no author and no year' }])
})
