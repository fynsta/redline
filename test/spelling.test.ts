import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { spelling } from '../client/tex.ts'

const marks = (state: EditorState) => {
  const found: string[] = []
  state.field(spelling).between(0, state.doc.length, (from, to) => { found.push(`${from}-${to}`) })
  return found
}

test('spell-check marks after edits match a scan of the whole text', () => {
  const doc = String.raw`\section{Intro}\label{sec:a}
Some text with $x^2$ and \emph{words}. % a comment

\begin{equation}
  \int_0^1 f(x)\,dx
\end{equation}
More words \cite{key} here.

\[ a + b \]
Last paragraph.`
  let state = EditorState.create({ doc, extensions: spelling })
  // typing that opens and closes math, splits and joins paragraphs, and breaks an environment
  // each edit: before the first `at` in the text, delete `cut` characters and insert `text`
  const edits: [at: string, cut: number, text: string][] = [
    ['and', 0, '$'], // opens math that runs on
    ['words}', 0, '$ y'], // and closes it
    ['dx', 0, ' + g(x)'], // inside the equation, lines below its \begin
    ['\\end{equation}', 4, 'END'], // breaks the environment
    ['END{', 0, '\n\n'], // splits it with a blank line
    ['\n\nEND', 2, ''], // and joins it again
    ['END', 3, '\\end'], // and mends it
    ['\\[', 0, '\\begin{align}\n'],
    ['Last', 0, '\\]'],
  ]
  for (const [at, cut, text] of edits) {
    const from = state.doc.toString().indexOf(at)
    assert.ok(from >= 0, at)
    state = state.update({ changes: { from, to: from + cut, insert: text } }).state
    assert.deepEqual(marks(state), marks(EditorState.create({ doc: state.doc, extensions: spelling })), `after ${JSON.stringify(text)} before ${JSON.stringify(at)}`)
  }
})
