// A notebook in the editor as cells: each marker line is drawn as a cell's header, a code cell's outputs follow
// its source, and a Markdown cell shows rendered until the cursor enters it. The document stays the one text
// (see server/notebook.ts), so threads and edits work on it as on any file.
import { Prec, StateEffect, StateField, type EditorState, type Extension, type Range, type Text } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from '@codemirror/view'
import { CELL, marker, pair } from '../server/notebook.ts'
import { frame, outputDom, render, type Cell } from './notebook.ts'

/** What the notebook file holds for each cell: outputs, count, whether it runs. */
export const setCells = StateEffect.define<Cell[]>()
/** Shows every Markdown cell rendered, as when a file opens. */
export const closeCells = StateEffect.define<null>()

/** A cell in the text: its marker line starts at `head`, its source is `from`..`to`. */
type Span = { type: string; head: number; from: number; to: number }
export function spans(doc: Text): Span[] {
  const found: Span[] = []
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const type = CELL.exec(line.text)?.[1]
    if (type) found.push({ type, head: line.from, from: line.to + 1, to: doc.length })
  }
  found.forEach((span, index) => {
    if (found[index + 1]) span.to = found[index + 1].head - 1
    // a marker with no line under it
    span.from = Math.min(span.from, span.to)
  })
  return found
}

const button = (label: string, title: string, run: () => void) => {
  const el = Object.assign(document.createElement('button'), { textContent: label, title })
  // mousedown: the editor keeps the keyboard
  el.addEventListener('mousedown', (event) => { event.preventDefault(); run() })
  return el
}

type Options = { /** Runs the code cell at an index. */ run: (index: number) => void; /** Whether a stretch of the text holds something only its source shows, as a thread's passage. */ marked: (state: EditorState, from: number, to: number) => boolean }

export function cellView(options: Options): Extension {
  class Header extends WidgetType {
    index: number
    type: string
    count: string
    /** whether the cursor is in the cell */
    on: boolean
    constructor(index: number, type: string, count: string, on: boolean) {
      super()
      this.index = index
      this.type = type
      this.count = count
      this.on = on
    }
    eq(other: Header) { return other.index === this.index && other.type === this.type && other.count === this.count && other.on === this.on }
    toDOM(view: EditorView) {
      const { index, type } = this
      const span = () => spans(view.state.doc)[index]
      const el = Object.assign(document.createElement('div'), { className: `rl-cellhead ${this.on ? 'rl-on' : ''}` })
      if (type === 'code') {
        const run = this.count === '[*]' ? Object.assign(document.createElement('i'), { className: 'rl-spin', title: 'Running' }) : button('▶', 'Run this cell (Shift+Enter)', () => options.run(index))
        run.classList.add('rl-run')
        el.append(run, Object.assign(document.createElement('span'), { className: 'rl-count', textContent: this.count }))
      }
      const other = type === 'code' ? 'markdown' : 'code'
      const acts = Object.assign(document.createElement('span'), { className: 'rl-cellacts' })
      /** Swaps this cell with the one `by` places on; the cursor goes along. */
      const move = (by: -1 | 1) => {
        const all = spans(view.state.doc)
        const [first, second] = by < 0 ? [all[index - 1], all[index]] : [all[index], all[index + 1]]
        if (!first || !second) return
        const text = (cell: Span) => view.state.sliceDoc(cell.head, cell.to)
        const mine = all[index]
        const start = by < 0 ? first.head : first.head + text(second).length + 1
        view.dispatch({ changes: { from: first.head, to: second.to, insert: `${text(second)}\n${text(first)}` }, selection: { anchor: start + mine.from - mine.head }, scrollIntoView: true })
        view.focus()
      }
      const add = (kind: string) => {
        const insert = `\n${marker(kind)}\n`
        view.dispatch({ changes: { from: span().to, insert }, selection: { anchor: span().to + insert.length }, scrollIntoView: true })
        view.focus()
      }
      acts.append(
        button(type[0].toUpperCase() + type.slice(1), `Change to a ${other} cell`, () => view.dispatch({ changes: { from: span().head, to: view.state.doc.lineAt(span().head).to, insert: marker(other) } })),
        button('↑', 'Move this cell up', () => move(-1)),
        button('↓', 'Move this cell down', () => move(1)),
        button('+ Code', 'Add a code cell below', () => add('code')),
        button('+ Markdown', 'Add a Markdown cell below', () => add('markdown')),
        button('Delete', 'Delete this cell and its outputs', () => {
          const { head, to } = span()
          // with the line break that parted it from the cell before, or from the one after
          view.dispatch({ changes: head ? { from: head - 1, to } : { from: head, to: Math.min(to + 1, view.state.doc.length) } })
        }),
      )
      el.append(acts)
      return el
    }
  }

  class Outputs extends WidgetType {
    key: string
    outputs: any[]
    constructor(key: string, outputs: any[]) {
      super()
      this.key = key
      this.outputs = outputs
    }
    eq(other: Outputs) { return other.key === this.key }
    toDOM(view: EditorView) {
      const el = Object.assign(document.createElement('div'), { className: 'rl-outs' })
      el.append(...this.outputs.map((out) => outputDom(out, () => view.requestMeasure())))
      return el
    }
  }

  class Rendered extends WidgetType {
    source: string
    constructor(source: string) {
      super()
      this.source = source
    }
    eq(other: Rendered) { return other.source === this.source }
    toDOM(view: EditorView) {
      const el = Object.assign(document.createElement('div'), { className: 'rl-md', title: 'Click to edit' })
      el.append(frame(render(this.source), () => view.requestMeasure()))
      el.addEventListener('mousedown', (event) => {
        event.preventDefault()
        view.dispatch({ selection: { anchor: view.posAtDOM(el) } })
        view.focus()
      })
      return el
    }
  }

  type Value = { cells: Cell[]; keys: string[]; /** index of the cell the cursor is in, which a Markdown cell shows as source; -1 for none */ editing: number; deco: DecorationSet; heads: DecorationSet }
  function draw(state: EditorState, value: Omit<Value, 'deco' | 'heads'>): Value {
    const deco: Range<Decoration>[] = []
    const heads: Range<Decoration>[] = []
    const found = spans(state.doc)
    // by what they read, not by place: the text may be ahead of the file by a cell added, moved or removed
    const pairs = pair(value.cells, found.map((span) => ({ type: span.type, source: state.sliceDoc(span.from, span.to) })))
    found.forEach((span, index) => {
      const cell = value.cells[pairs[index]]
      const count = `[${cell?.busy ? '*' : (cell?.count ?? ' ')}]`
      const on = index === value.editing
      heads.push(Decoration.replace({ widget: new Header(index, span.type, count, on), block: true }).range(span.head, state.doc.lineAt(span.head).to))
      const source = state.sliceDoc(span.from, span.to)
      if (span.type === 'markdown' && index !== value.editing && source.trim() && !options.marked(state, span.from, span.to)) {
        deco.push(Decoration.replace({ widget: new Rendered(source), block: true }).range(span.from, span.to))
      } else {
        for (let pos = span.from; pos <= span.to; ) {
          const line = state.doc.lineAt(pos)
          const cls = [span.type === 'code' ? 'rl-code' : 'rl-text', pos === span.from && 'rl-first', line.to >= span.to && 'rl-last', on && 'rl-on']
          deco.push(Decoration.line({ class: cls.filter(Boolean).join(' ') }).range(line.from))
          pos = line.to + 1
        }
      }
      if (span.type === 'code' && cell?.outputs.length) deco.push(Decoration.widget({ widget: new Outputs(value.keys[pairs[index]], cell.outputs), block: true, side: 1 }).range(span.to))
    })
    return { ...value, deco: Decoration.set([...heads, ...deco], true), heads: Decoration.set(heads) }
  }

  const field = StateField.define<Value>({
    create: (state) => draw(state, { cells: [], keys: [], editing: -1 }),
    update(value, transaction) {
      let { cells, keys, editing } = value
      for (const effect of transaction.effects) if (effect.is(setCells)) { cells = effect.value; keys = cells.map((cell) => JSON.stringify(cell.outputs)) }
      if (transaction.effects.some((effect) => effect.is(closeCells))) editing = -1
      else if (transaction.selection) {
        const { head } = transaction.selection.main
        editing = spans(transaction.state.doc).findIndex((span) => head >= span.head && head <= span.to)
      }
      return draw(transaction.state, { cells, keys, editing })
    },
    provide: (field) => [
      EditorView.decorations.from(field, (value) => value.deco),
      // the cursor steps over a header as over one character
      EditorView.atomicRanges.of((view) => view.state.field(field).heads),
    ],
  })

  /** Whether the cursor stands alone at a cell's start (`edge` 'from') or end ('to'), where deleting on would join two cells. */
  const atEdge = (edge: 'from' | 'to') => (view: EditorView) => {
    const { main } = view.state.selection
    const found = spans(view.state.doc)
    return main.empty && found.some((span, index) => span[edge] === main.head && (edge === 'from' || index < found.length - 1))
  }
  /** An arrow key that would leave the cursor's cell goes to the end of the cell before or the start of the one after, rendered or not. */
  const leave = (forward: boolean) => (view: EditorView) => {
    const { main } = view.state.selection
    const found = spans(view.state.doc)
    const index = found.findIndex((span) => main.head >= span.from && main.head <= span.to)
    const to = found[index + (forward ? 1 : -1)]
    const next = view.moveVertically(main, forward).head
    if (!main.empty || index < 0 || !to || (next >= found[index].from && next <= found[index].to)) return false
    view.dispatch({ selection: { anchor: forward ? to.from : to.to }, scrollIntoView: true })
    return true
  }
  return [
    field,
    // line numbers count the one text, markers included: they mean nothing beside cells
    EditorView.theme({ '.cm-gutters': { display: 'none' } }),
    Prec.high(keymap.of([
      { key: 'ArrowUp', run: leave(false) },
      { key: 'ArrowDown', run: leave(true) },
      { key: 'Backspace', run: atEdge('from') },
      { key: 'Delete', run: atEdge('to') },
      { key: 'Escape', run: (view) => spans(view.state.doc)[view.state.field(field).editing]?.type === 'markdown' && (view.dispatch({ effects: closeCells.of(null) }), true) },
    ])),
  ]
}
