// The CodeMirror editor: source text with thread anchors and proposed edits drawn into it.
import { EditorView, basicSetup } from 'codemirror'
import { Compartment, StateEffect, StateField, type Extension } from '@codemirror/state'
import { Decoration, WidgetType, keymap, type DecorationSet } from '@codemirror/view'
import { HighlightStyle, StreamLanguage, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { markdown } from '@codemirror/lang-markdown'
import { commonEnds } from '../server/text.ts'

/** A stretch of the document drawn for a thread; `insert` adds proposed text after it. */
export type Mark = { from: number; to: number; cls: string; thread: string; insert?: string }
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
  // the editor's own dark looks (cursor, search panel, tooltips), with a selection that shows on the dark page
  EditorView.theme({ '.cm-selectionBackground, &.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { background: '#243b80' } }, { dark: true }),
  // the syntax colours are made for a white page: on a dark one each is mixed with white
  syntaxHighlighting(HighlightStyle.define(defaultHighlightStyle.specs.map((spec) => (spec.color ? { ...spec, color: `color-mix(in srgb, ${spec.color} 45%, white)` } : spec)))),
]
const languageFor = (file: string): Extension => (/\.(md|markdown)$/i.test(file) ? markdown() : /\.(tex|sty|cls)$/i.test(file) ? StreamLanguage.define(stex) : [])

export function createEditor(
  parent: HTMLElement,
  on: { edit: (text: string) => void; select: (selection: Selection) => void; thread: (id: string) => void; toPdf: (line: number) => void },
) {
  let loading = false
  const view = new EditorView({
    parent,
    extensions: [
      basicSetup,
      EditorView.lineWrapping,
      language.of([]),
      scheme.of([]),
      marksField,
      keymap.of([{ key: 'Mod-j', run: (v) => { on.toPdf(v.state.doc.lineAt(v.state.selection.main.head).number); return true } }]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !loading) on.edit(update.state.doc.toString())
        if (update.selectionSet || update.docChanged) {
          const { from, to } = update.state.selection.main
          on.select({ from, to, text: update.state.sliceDoc(from, to) })
        }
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
