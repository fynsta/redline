// The CodeMirror editor: source text with thread anchors and proposed edits drawn into it.
import { EditorView, basicSetup } from 'codemirror'
import { Compartment, StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, WidgetType, keymap, showTooltip, type DecorationSet, type Tooltip } from '@codemirror/view'
import { HighlightStyle, StreamLanguage, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { markdown } from '@codemirror/lang-markdown'
import { commonEnds } from '../server/text.ts'
import { onEnter } from './api.ts'
import { searchPanelOpen } from '@codemirror/search'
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
const scheme = new Compartment()
const dark = [
  // the editor's own dark looks (cursor, tooltips); the selection's colour is in style.css
  EditorView.theme({}, { dark: true }),
  // the syntax colours are made for a white page: on a dark one each is mixed with white
  syntaxHighlighting(HighlightStyle.define(defaultHighlightStyle.specs.map((spec) => (spec.color ? { ...spec, color: `color-mix(in srgb, ${spec.color} 45%, white)` } : spec)))),
]
const languageFor = (file: string): Extension => (/\.(md|markdown)$/i.test(file) ? markdown() : /\.(tex|sty|cls)$/i.test(file) ? StreamLanguage.define(stex) : [])

export function createEditor(
  parent: HTMLElement,
  on: { edit: (text: string) => void; thread: (id: string) => void; toPdf: (line: number) => void; comment: (text: string, on: Selection) => Promise<boolean> },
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
  const view = new EditorView({
    parent,
    extensions: [
      basicSetup,
      searchBar,
      EditorView.lineWrapping,
      language.of([]),
      scheme.of([]),
      marksField,
      askField,
      keymap.of([{ key: 'Mod-j', run: (v) => { on.toPdf(v.state.doc.lineAt(v.state.selection.main.head).number); return true } }]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !loading) on.edit(update.state.doc.toString())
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
    setDark: (on: boolean) => view.dispatch({ effects: scheme.reconfigure(on ? dark : []) }),
    cursorLine: () => view.state.doc.lineAt(view.state.selection.main.head).number,
    /** Opens another file. */
    open(file: string, text: string) {
      loading = true
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 }, effects: language.reconfigure(languageFor(file)), scrollIntoView: true })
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
