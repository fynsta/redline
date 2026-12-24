import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EditorState } from '@codemirror/state'
import { insertCite, spelling, uses } from '../client/tex.ts'

const marks = (state: EditorState) => {
  const found: string[] = []
  state.field(spelling).between(0, state.doc.length, (from, to) => { found.push(`${from}-${to}`) })
  // and the names the checks and hovers go by, kept up the same way
  return [...found, ...state.field(uses).map((use) => `${use.kind} ${use.name} ${use.from}-${use.to}`)]
}

test('spell-check marks and names after edits match a scan of the whole text', () => {
  const doc = String.raw`\section{Intro}\label{sec:a}
Some text with $x^2$ and \emph{words}. % a comment

\begin{equation}
  \int_0^1 f(x)\,dx
\end{equation}
More words \cite{key} here.

\[ a + b \]
Last paragraph.`
  let state = EditorState.create({ doc, extensions: [spelling, uses] })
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
    ['key', 0, 'other,'], // a second name in a list
    ['\\cite', 0, '% '], // commented out
    ['Some', 0, 'See \\ref{sec:a\n'], // an argument left open
    ['text', 0, '} '], // and closed on the next line
    ['More', 0, '\\ref{x,\ny} '], // an argument over two lines
    ['y} ', 0, '\n'], // torn apart by a blank line
  ]
  for (const [at, cut, text] of edits) {
    const from = state.doc.toString().indexOf(at)
    assert.ok(from >= 0, at)
    state = state.update({ changes: { from, to: from + cut, insert: text } }).state
    assert.deepEqual(marks(state), marks(EditorState.create({ doc: state.doc, extensions: [spelling, uses] })), `after ${JSON.stringify(text)} before ${JSON.stringify(at)}`)
  }
})

test('insertCite adds to the \cite the cursor is in without touching its keys, else writes a new one', () => {
  const cited = (text: string) => {
    const at = text.indexOf('|')
    let state = EditorState.create({ doc: text.replace('|', ''), selection: { anchor: at } })
    insertCite({ get state() { return state }, dispatch: (spec: object) => { state = state.update(spec).state }, focus() {} } as any, 'new')
    return state.doc.toString()
  }
  assert.deepEqual(['a | b', '\\cite{|}', '\\cite{|a}', '\\cite[p. 1]{a|b, c}', '\\citep{a, |}', '\\cite{a}|'].map(cited), ['a \\cite{new} b', '\\cite{new}', '\\cite{a,new}', '\\cite[p. 1]{ab,new, c}', '\\citep{a, new}', '\\cite{a}\\cite{new}'])
})
