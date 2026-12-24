// The CodeMirror editor: source text with thread anchors and proposed edits drawn into it.
import { EditorView, basicSetup } from 'codemirror'
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from '@codemirror/state'
import { lintGutter } from '@codemirror/lint'
import { alignColumns, bibSupport, buildIssues, insertCite, recheck, selectionToTable, showBuildIssues, texLanguageData, texSupport, wrapInEnvironment, type TexActions } from './tex.ts'
import { Decoration, WidgetType, keymap, showTooltip, type DecorationSet, type Tooltip } from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { HighlightStyle, StreamLanguage, type StreamParser, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { markdown } from '@codemirror/lang-markdown'
import { commonEnds } from '../server/text.ts'
import { CELL, cellAt, isNotebook } from '../server/notebook.ts'
import { cellView, closeCells, setCells } from './cells.ts'
import type { Cell } from './notebook.ts'
import { python } from '@codemirror/legacy-modes/mode/python'
import { r } from '@codemirror/legacy-modes/mode/r'
import { julia } from '@codemirror/legacy-modes/mode/julia'
import { javascript, typescript } from '@codemirror/legacy-modes/mode/javascript'
import { c, cpp, csharp, java, kotlin, scala } from '@codemirror/legacy-modes/mode/clike'
import { standardSQL } from '@codemirror/legacy-modes/mode/sql'
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { rust } from '@codemirror/legacy-modes/mode/rust'
import { go } from '@codemirror/legacy-modes/mode/go'
import { haskell } from '@codemirror/legacy-modes/mode/haskell'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { octave } from '@codemirror/legacy-modes/mode/octave'
import { fSharp, oCaml } from '@codemirror/legacy-modes/mode/mllike'
import { onEnter } from './api.ts'
import { openSearchPanel, searchPanelOpen } from '@codemirror/search'
import { searchBar } from './search.ts'

/** A stretch of the document drawn for a thread; `insert` adds proposed text after it, `dot` a small clickable marker titled with it. */
export type Mark = { from: number; to: number; cls: string; thread: string; insert?: string; dot?: string }
export type Selection = { from: number; to: number; text: string }

class Inserted extends WidgetType {
  text: string
  thread: string
  constructor(text: string, thread: string) {
    super()
    this.text = text
    this.thread = thread
  }
  eq(other: Inserted) { return other.text === this.text && other.thread === this.thread }
  toDOM() {
    const span = document.createElement('span')
    span.className = 'rl-ins'
    span.dataset.thread = this.thread
    span.textContent = this.text
    return span
  }
}

/** A resolved thread's place in the text: a click opens it again. */
class Dot extends WidgetType {
  title: string
  thread: string
  constructor(title: string, thread: string) {
    super()
    this.title = title
    this.thread = thread
  }
  eq(other: Dot) { return other.title === this.title && other.thread === this.thread }
  toDOM() {
    const span = document.createElement('span')
    span.className = 'rl-dot'
    span.dataset.thread = this.thread
    span.title = this.title
    return span
  }
  // let the editor's click handler see clicks on it
  ignoreEvent() { return false }
}

const setMarks = StateEffect.define<Mark[]>()
const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, transaction) {
    marks = marks.map(transaction.changes)
    for (const effect of transaction.effects) {
      if (!effect.is(setMarks)) continue
      const length = transaction.state.doc.length
      const ranges = effect.value
        .filter((mark) => mark.to <= length)
        .flatMap((mark) => [
          ...(mark.to > mark.from ? [Decoration.mark({ class: mark.cls, attributes: { 'data-thread': mark.thread } }).range(mark.from, mark.to)] : []),
          ...(mark.insert ? [Decoration.widget({ widget: new Inserted(mark.insert, mark.thread), side: 1 }).range(mark.to)] : []),
          ...(mark.dot ? [Decoration.widget({ widget: new Dot(mark.dot, mark.thread), side: 1 }).range(mark.to)] : []),
        ])
      marks = Decoration.set(ranges, true)
    }
    return marks
  },
  provide: (field) => EditorView.decorations.from(field),
})

const language = new Compartment()
const cells = new Compartment()
const scheme = new Compartment()
// CodeMirror's colours, and ones for what it leaves plain: calls, names, operators
const COLOURS = [
  ...defaultHighlightStyle.specs,
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#005cc5' },
  { tag: tags.standard(tags.variableName), color: '#0e7490' },
  { tag: tags.operator, color: '#b45309' },
  { tag: tags.variableName, color: '#1e3a8a' },
  { tag: tags.propertyName, color: '#9a6700' },
  { tag: tags.number, color: '#116644' },
  { tag: tags.comment, color: '#6a737d', fontStyle: 'italic' },
]
const light = syntaxHighlighting(HighlightStyle.define(COLOURS))
const dark = [
  // the editor's own dark looks (cursor, tooltips); the selection's colour is in style.css
  EditorView.theme({}, { dark: true }),
  // the syntax colours are made for a white page: on a dark one each is mixed with white
  syntaxHighlighting(HighlightStyle.define(COLOURS.map((spec) => (spec.color ? { ...spec, color: `color-mix(in srgb, ${spec.color} 45%, white)` } : spec)))),
]
// by the language a notebook's kernel names, in lower case; one that is not here is highlighted as Python
const MODES: Record<string, StreamParser<any>> = {
  python, r, julia, javascript, typescript, c, java, kotlin, scala, ruby, rust, go, haskell, lua, octave,
  'c++': cpp, 'c#': csharp, 'f#': fSharp, ocaml: oCaml, sql: standardSQL, bash: shell, sh: shell, matlab: octave,
}
// as CodeMirror copies a mode's state that has no copyState of its own
const copy = (state: any) => Object.fromEntries(Object.entries(state).map(([name, value]) => [name, Array.isArray(value) ? value.slice() : value]))
/** A notebook's text: code cells in the kernel's language, Markdown cells with their main marks. */
const notebook = (mode: StreamParser<any>) =>
  StreamLanguage.define<{ type: string; inner: unknown }>({
    startState: (indent) => ({ type: 'markdown', inner: mode.startState!(indent) }),
    copyState: (state) => ({ type: state.type, inner: mode.copyState ? mode.copyState(state.inner) : copy(state.inner) }),
    token(stream, state) {
      const cell = stream.sol() && stream.match(CELL)
      if (cell) {
        state.type = (cell as RegExpMatchArray)[1]
        return 'meta'
      }
      if (state.type === 'code') {
        const style = mode.token(stream, state.inner)
        // a name with a bracket after it is a call, which the modes do not tell from any other name
        return (style === 'variable' || style === 'property') && stream.peek() === '(' ? `${style === 'variable' ? 'variableName' : 'propertyName'}.function` : style
      }
      if (state.type === 'markdown') {
        if (stream.sol() && stream.match(/^#{1,6} .*/)) return 'heading'
        if (stream.match(/^(`+)[^`]+\1/) || stream.match(/^\$[^$]+\$/)) return 'monospace'
        if (stream.match(/^\*\*[^*]+\*\*/)) return 'strong'
        if (stream.match(/^([*_])[^*_]+\1/)) return 'emphasis'
        if (stream.match(/^\[[^\]]*\]\([^)]*\)/)) return 'link'
        stream.next()
        stream.eatWhile(/[^`$*_[]/)
        return null
      }
      stream.skipToEnd()
      return null
    },
  })
const notebooks: Record<string, Extension> = {}
const notebookIn = (code: string) => {
  const name = code.toLowerCase()
  return (notebooks[name] ??= notebook(MODES[name] ?? python))
}
const languageFor = (file: string, on: TexActions): Extension =>
  isNotebook(file) ? notebookIn('python') : /\.(md|markdown)$/i.test(file) ? markdown() : /\.(tex|sty|cls)$/i.test(file) ? [StreamLanguage.define(stex), EditorState.languageData.of(() => [texLanguageData]), texSupport(file, on)] : /\.bib$/i.test(file) ? bibSupport(file, on) : []

export function createEditor(
  parent: HTMLElement,
  on: { edit: (text: string) => void; thread: (id: string) => void; toPdf: (line: number) => void; /** The cursor has moved, or the text around it. */ moved: () => void; comment: (text: string, on: Selection) => Promise<boolean>; /** Runs the notebook cell at an index; false when the file is no notebook. */ run: (index: number) => boolean } & TexActions,
) {
  let loading = false
  /** A box under the selection to comment on it; a click in it takes the keyboard, Esc gives it back. */
  const askBox = (view: EditorView) => {
    const dom = document.createElement('div')
    dom.className = 'rl-ask'
    const box = dom.appendChild(document.createElement('textarea'))
    box.rows = 2
    box.placeholder = 'Comment to start a thread with the AI (Enter sends)'
    box.setAttribute('aria-label', 'Comment on the selection')
    const close = () => { view.dispatch({ selection: { anchor: view.state.selection.main.to } }); view.focus() }
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') return close()
      onEnter(async () => {
        const { from, to } = view.state.selection.main
        // a comment that failed to send stays in the box
        if (box.value.trim() && (await on.comment(box.value, { from, to, text: view.state.sliceDoc(from, to) }))) close()
      })(event)
    })
    return { dom }
  }
  const askField = StateField.define<Tooltip | null>({
    create: () => null,
    update(tip, transaction) {
      // hidden while Cmd+F steps through matches, back when the bar closes on the match
      const searching = searchPanelOpen(transaction.state)
      if (!transaction.selection && !transaction.docChanged && searching === searchPanelOpen(transaction.startState)) return tip
      const { from, to } = transaction.state.selection.main
      return !searching && transaction.state.sliceDoc(from, to).trim() ? { pos: to, create: askBox } : null
    },
    provide: (field) => showTooltip.from(field),
  })
  const notebookCells = cellView({
    run: (index) => on.run(index),
    // a resolved thread's dot is no reason to show a Markdown cell's source
    marked: (state, from, to) => {
      let found = false
      state.field(marksField).between(from, to, (_from, _to, mark) => { found ||= !(mark.spec.widget instanceof Dot) })
      return found
    },
  })
  const view = new EditorView({
    parent,
    extensions: [
      basicSetup,
      searchBar,
      // a label nobody uses is no reason for a mark beside the line
      lintGutter({ markerFilter: (found) => found.filter((diagnostic) => diagnostic.severity !== 'hint') }),
      buildIssues,
      EditorView.lineWrapping,
      language.of([]),
      scheme.of(light),
      marksField,
      // after marksField, which it reads
      cells.of([]),
      askField,
      // as in Jupyter: run the cell and go on to the next
      Prec.high(keymap.of([{
        key: 'Shift-Enter',
        run: (v) => {
          const head = v.state.selection.main.head
          if (!on.run(cellAt(v.state.sliceDoc(0, head)))) return false
          for (let n = v.state.doc.lineAt(head).number + 1; n < v.state.doc.lines; n++) {
            if (!CELL.test(v.state.doc.line(n).text)) continue
            v.dispatch({ selection: { anchor: v.state.doc.line(n + 1).from }, scrollIntoView: true })
            break
          }
          return true
        },
      }])),
      keymap.of([{ key: 'Mod-j', run: (v) => { on.toPdf(v.state.doc.lineAt(v.state.selection.main.head).number); return true } }]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !loading) on.edit(update.state.doc.toString())
        if ((update.selectionSet || update.docChanged) && !loading) on.moved()
      }),
      EditorView.domEventHandlers({
        click: (event) => {
          const id = (event.target as HTMLElement).closest<HTMLElement>('[data-thread]')?.dataset.thread
          if (id) on.thread(id)
        },
      }),
    ],
  })

  return {
    text: () => view.state.doc.toString(),
    focus: () => view.focus(),
    setDark: (on: boolean) => view.dispatch({ effects: scheme.reconfigure(on ? dark : light) }),
    cursorLine: () => view.state.doc.lineAt(view.state.selection.main.head).number,
    /** Opens another file. */
    open(file: string, text: string) {
      loading = true
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 }, effects: [language.reconfigure(languageFor(file, on)), cells.reconfigure(isNotebook(file) ? notebookCells : []), setCells.of([]), closeCells.of(null)], scrollIntoView: true })
      loading = false
    },
    /** Takes the file's new content from disk, changing only what differs so the cursor stays. */
    sync(text: string) {
      const current = view.state.doc.toString()
      if (current === text) return
      const { prefix, suffix } = commonEnds(current, text)
      loading = true
      view.dispatch({ changes: { from: prefix, to: current.length - suffix, insert: text.slice(prefix, text.length - suffix) } })
      loading = false
    },
    /** What the open notebook's file holds for each cell, and the language of its code. */
    setCells: (data: Cell[], code: string) => view.dispatch({ effects: [setCells.of(data), language.reconfigure(notebookIn(code))] }),
    /** Marks the build's errors and warnings on their lines of the open file; they move with the text until the next build. */
    setIssues: (issues: { line: number; message: string; severity: 'error' | 'warning' }[]) => showBuildIssues(view, issues),
    /** Checks the names in the open file again: a file of the project changed. */
    recheck: () => recheck(view),
    cite: (key: string) => insertCite(view, key),
    /** Runs a command on the text; false when it does not apply where the cursor is. */
    run: (command: 'align' | 'table' | 'wrap' | 'find') => ({ align: alignColumns, table: selectionToTable, wrap: wrapInEnvironment, find: openSearchPanel })[command](view),
    setMarks: (marks: Mark[]) => view.dispatch({ effects: setMarks.of(marks) }),
    /** Puts the cursor at `pos`, or selects up to `to`, and takes the keyboard. */
    reveal(pos: number, to = pos) {
      const end = view.state.doc.length
      pos = Math.min(pos, end)
      view.dispatch({ selection: { anchor: pos, head: Math.min(to, end) }, effects: EditorView.scrollIntoView(pos, { y: 'center' }) })
      view.focus()
    },
    revealLine(line: number) {
      this.reveal(view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines))).from)
    },
  }
}
