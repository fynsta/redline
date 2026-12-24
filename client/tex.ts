// What the editor adds for LaTeX: completion, hovers and Cmd-click on references, checks, a math preview, spell
// checking of the prose only, folding of environments, renaming, pasted images, $ closing, and Cmd+B / Cmd+I.
import katex from 'katex'
import { EditorSelection, Prec, StateEffect, StateField, type EditorState, type Extension, type Transaction } from '@codemirror/state'
import { Decoration, EditorView, hoverTooltip, keymap, showTooltip, type Command, type DecorationSet, type Tooltip } from '@codemirror/view'
import { snippet } from '@codemirror/autocomplete'
import { foldService } from '@codemirror/language'
import { forceLinting, linter, type Diagnostic } from '@codemirror/lint'
import { checkBib, checkTex } from '../server/texcheck.ts'
import { bibKeys, inputPath, texUses, uncomment, type TexUse } from '../server/text.ts'
import { isTable, parseCells, alignTable, tableRows, toTabular } from './table.ts'
import { known, namesStale, projectNames, texCompletions } from './complete.ts'

/** Calls `rescan` for each paragraph an edit touched, out to the blank lines on either side: no argument or formula crosses one. */
function eachEditedParagraph({ state, changes }: Transaction, rescan: (from: number, to: number) => void) {
  changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
    let start = state.doc.lineAt(fromB)
    let end = state.doc.lineAt(toB)
    // at least one line each way: an edit that leaves its own line blank changes the paragraphs beside it
    if (start.number > 1) do start = state.doc.line(start.number - 1); while (start.number > 1 && start.text.trim())
    if (end.number < state.doc.lines) do end = state.doc.line(end.number + 1); while (end.number < state.doc.lines && end.text.trim())
    rescan(start.from, end.to)
  })
}

const usesIn = (state: EditorState, from: number, to: number) =>
  texUses(uncomment(state.sliceDoc(from, to))).map((use) => ({ ...use, from: from + use.from, to: from + use.to }))
/** Every label, reference, citation and file name in the text, in order; an edit rescans only the paragraphs it touches. */
export const uses = StateField.define<TexUse[]>({
  create: (state) => usesIn(state, 0, state.doc.length),
  update(found, transaction) {
    if (!transaction.docChanged) return found
    found = found.map((use) => ({ ...use, from: transaction.changes.mapPos(use.from, 1), to: transaction.changes.mapPos(use.to, -1) }))
    eachEditedParagraph(transaction, (from, to) => {
      found = [...found.filter((use) => use.to < from), ...usesIn(transaction.state, from, to), ...found.filter((use) => use.from > to)]
    })
    return found
  },
})
const useAt = (state: EditorState, pos: number) => state.field(uses).find((use) => pos >= use.from && pos <= use.to)

/** Where a label or key that is used is defined, with what to show about it; undefined when it is nowhere. */
function lookup({ kind, name }: TexUse) {
  if (kind === 'ref') {
    const label = known.names.labels.find((l) => l.name === name)
    return label && { file: label.file, line: label.line, text: label.context }
  }
  const key = known.names.keys.find((k) => k.name === name)
  return key && { file: key.file, line: key.line, text: key.info || key.name }
}

const hovers = hoverTooltip((view, pos) => {
  const use = useAt(view.state, pos)
  if (use?.kind !== 'ref' && use?.kind !== 'cite') return null
  const found = lookup(use)
  return {
    pos: use.from,
    end: use.to,
    create() {
      const dom = document.createElement('div')
      dom.className = 'rl-texhover'
      const where = dom.appendChild(document.createElement('small'))
      where.textContent = found ? `${found.file}:${found.line} · ${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl+'}click to open · F2 to rename` : 'Not defined anywhere in the project'
      if (found) dom.appendChild(document.createElement('div')).textContent = found.text
      return { dom }
    },
  }
})

/** Cmd-click (Ctrl-click) on a \ref, \cite, \input or \include opens where it points. */
const jumps = (open: (file: string, line: number) => void) =>
  EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!(event.metaKey || event.ctrlKey)) return false
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY })
      const use = pos == null ? undefined : useAt(view.state, pos)
      if (!use || use.kind === 'label' || use.kind === 'graphic') return false
      if (use.kind === 'input') open(inputPath(known.names.root, use.name), 1)
      else {
        const found = lookup(use)
        if (!found) return false
        open(found.file, found.line)
      }
      event.preventDefault()
      return true
    },
  })

/** The last build's errors and warnings in the open file, carried along as the text changes until the next build. */
const setIssues = StateEffect.define<Diagnostic[]>()
const checkAgain = StateEffect.define<null>()
export const buildIssues = StateField.define<Diagnostic[]>({
  create: () => [],
  update(issues, transaction) {
    for (const effect of transaction.effects) if (effect.is(setIssues)) return effect.value
    return transaction.docChanged ? issues.map((d) => ({ ...d, from: transaction.changes.mapPos(d.from), to: transaction.changes.mapPos(d.to) })) : issues
  },
})

/** Shows a build's errors and warnings on their lines of the open file. */
export function showBuildIssues(view: EditorView, issues: { line: number; message: string; severity: 'error' | 'warning' }[]) {
  const doc = view.state.doc
  const diagnostics = issues
    .filter((issue) => issue.line >= 1 && issue.line <= doc.lines)
    .map(({ line, message, severity }) => ({ from: doc.line(line).from, to: doc.line(line).to, severity, message, source: 'LaTeX' }))
  view.dispatch({ effects: setIssues.of(diagnostics) })
  forceLinting(view)
}
/** Checks the open file again after a file of the project changed. */
export function recheck(view: EditorView) {
  namesStale()
  view.dispatch({ effects: checkAgain.of(null) })
  forceLinting(view)
}

const checks = (file: string) =>
  linter(async (view) => {
    await projectNames()
    const found = !known.loaded ? [] : file.endsWith('.bib') ? checkBib(file, view.state.doc.toString(), known.names) : checkTex(file, view.state.field(uses), known.names)
    // what is only not needed is shown faded
    return [...view.state.field(buildIssues), ...found.map((f): Diagnostic => ({ ...f, source: 'LaTeX', ...(f.severity === 'hint' && { markClass: 'rl-unused' }) }))]
  }, {
    delay: 500,
    // a build that finishes and a change in another file come without an edit here
    needsRefresh: (update) => update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setIssues) || effect.is(checkAgain))),
  })

const MATH_ENVS = /^(equation|align|gather|multline|eqnarray|displaymath|math)\*?$/
/** The formula around `pos`, as KaTeX takes it: display math, an environment, \( \) or $ $. */
export function mathAt(state: EditorState, pos: number): { from: number; to: number; tex: string; display: boolean } | null {
  const base = Math.max(0, pos - 5000)
  const text = state.sliceDoc(base, pos + 5000)
  const p = pos - base
  const region = (from: number, to: number, tex: string, display: boolean) => ({ from: base + from, to: base + to, tex, display })
  // an environment: the innermost math one open at pos
  const open: { name: string; at: number; inner: number }[] = []
  for (const m of text.slice(0, p).matchAll(/\\(begin|end)\{([^}]+)\}/g)) {
    if (!MATH_ENVS.test(m[2])) continue
    if (m[1] === 'begin') open.push({ name: m[2], at: m.index, inner: m.index + m[0].length })
    else if (open.at(-1)?.name === m[2]) open.pop()
  }
  const env = open.at(-1)
  if (env) {
    const close = `\\end{${env.name}}`
    const end = text.indexOf(close, p)
    if (end >= 0) {
      const inner = text.slice(env.inner, end)
      const kind = env.name.replace('*', '')
      const wrapped = kind === 'align' || kind === 'eqnarray' ? `\\begin{aligned}${inner}\\end{aligned}` : kind === 'gather' || kind === 'multline' ? `\\begin{gathered}${inner}\\end{gathered}` : inner
      return region(env.at, end + close.length, wrapped, kind !== 'math')
    }
  }
  for (const [start, stop, display] of [['\\[', '\\]', true], ['\\(', '\\)', false], ['$$', '$$', true]] as const) {
    const from = text.lastIndexOf(start, p - start.length)
    if (from < 0) continue
    // $$ opens and closes alike: count them up to the cursor
    if (start === '$$' ? (text.slice(0, from).split('$$').length - 1) % 2 : text.lastIndexOf(stop, p - 1) > from) continue
    const to = text.indexOf(stop, Math.max(p, from + start.length))
    if (to >= 0 && to + stop.length >= p) return region(from, to + stop.length, text.slice(from + start.length, to), display)
  }
  // $...$ within the paragraph
  const paragraph = Math.max(0, text.lastIndexOf('\n\n', p - 1) + 2)
  const paragraphEnd = text.indexOf('\n\n', p)
  let opened = -1
  for (const m of text.slice(paragraph, paragraphEnd < 0 ? undefined : paragraphEnd).matchAll(/\\.|\$\$|\$/g)) {
    const at = paragraph + m.index
    if (m[0] !== '$') continue
    if (opened < 0) {
      if (at >= p) break
      opened = at
    } else {
      if (at + 1 >= p) return region(opened, at + 1, text.slice(opened + 1, at), false)
      opened = -1
    }
  }
  return null
}

const mathPreview = StateField.define<Tooltip | null>({
  create: () => null,
  update(tip, transaction) {
    if (!transaction.selection && !transaction.docChanged) return tip
    const { main } = transaction.state.selection
    // a selection gets the box to comment on it instead
    const math = main.empty ? mathAt(transaction.state, main.head) : null
    if (!math?.tex.trim()) return null
    const tex = math.tex.replace(/\\(label|tag)\{[^}]*\}|\\nonumber|\\notag/g, '')
    return {
      pos: math.from,
      above: true,
      create() {
        const dom = document.createElement('div')
        dom.className = 'rl-math'
        // safe as HTML: KaTeX escapes the text, and without its `trust` option refuses \href, \url and HTML commands.
        // KaTeX adds the document's \gdef's to the macros it is given: a copy keeps them out of the next formula
        dom.innerHTML = katex.renderToString(tex, { displayMode: math.display, throwOnError: false, macros: { ...known.names.macros } })
        return { dom }
      },
    }
  },
  provide: (field) => showTooltip.from(field),
})

// what the spell checker skips: math, comments, commands, and the arguments that are names rather than words.
// No pattern crosses a blank line, as TeX's math and arguments do not, so a paragraph can be scanned on its own.
const INSIDE = String.raw`(?:(?!\n\s*\n)[\s\S])*?`
const NO_SPELL = new RegExp(
  [
    String.raw`\\begin\{(equation|align|gather|multline|eqnarray)(\*?)\}${INSIDE}\\end\{\1\2\}`,
    String.raw`\$\$${INSIDE}\$\$`, String.raw`\$(?:\\.|(?!\n\s*\n)[^$\\])*\$`, String.raw`\\\[${INSIDE}\\\]`, String.raw`\\\(${INSIDE}\\\)`,
    String.raw`(?<!\\)%.*`,
    String.raw`\\(?!hyperref)(?:label|\w*ref|[cC]ref|\w*cite\w*|begin|end|usepackage|documentclass|input|include|includegraphics|bibliography\w*|url|href|(?:re)?newcommand|newenvironment|ref)\*?(?:\[[^\]]*\])*\{[^}]*\}`,
    String.raw`\\[A-Za-z@]+\*?`,
  ].join('|'),
  'g',
)
const noSpell = Decoration.mark({ attributes: { spellcheck: 'false' } })
/** The marks for from..to, which starts at the start of a line. */
const skipSpelling = (state: EditorState, from: number, to: number) =>
  [...state.sliceDoc(from, to).matchAll(NO_SPELL)].filter((m) => m[0]).map((m) => noSpell.range(from + m.index, from + m.index + m[0].length))
/** Marks what the spell checker skips; an edit rescans only the paragraphs it touches. */
export const spelling = StateField.define<DecorationSet>({
  create: (state) => Decoration.set(skipSpelling(state, 0, state.doc.length)),
  update(marks, transaction) {
    if (!transaction.docChanged) return marks
    marks = marks.map(transaction.changes)
    eachEditedParagraph(transaction, (from, to) => {
      marks = marks.update({ filterFrom: from, filterTo: to, filter: () => false, add: skipSpelling(transaction.state, from, to) })
    })
    return marks
  },
  provide: (field) => EditorView.decorations.from(field),
})

/** \begin{x} folds up to its own \end{x}. */
const environments = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart)
  const begin = /\\begin\{([^}]+)\}/.exec(line.text)
  if (!begin) return null
  let depth = 0
  for (let n = line.number; n <= Math.min(state.doc.lines, line.number + 5000); n++) {
    const { text, from } = state.doc.line(n)
    const start = n === line.number ? begin.index : 0
    for (const m of text.slice(start).matchAll(/\\(begin|end)\{([^}]+)\}/g)) {
      if (m[2] !== begin[1]) continue
      depth += m[1] === 'begin' ? 1 : -1
      if (!depth) return n === line.number ? null : { from: line.to, to: from + start + m.index }
    }
  }
  return null
})

/** Wraps each selection in \command{}; with nothing selected, puts an empty one at the cursor unless `onlySelection`. */
const wrapIn = (command: string, onlySelection: boolean): Command => (view) => {
  if (onlySelection && view.state.selection.ranges.every((range) => range.empty)) return false
  const open = `\\${command}{`
  view.dispatch(view.state.changeByRange((range) => ({
    changes: [{ from: range.from, insert: open }, { from: range.to, insert: '}' }],
    range: EditorSelection.range(range.from + open.length, range.to + open.length),
  })))
  return true
}

/** Every environment in `text` with where its two names are, inner ones before the ones around them. */
export function environmentsIn(text: string) {
  const open: { name: string; from: number; to: number }[] = []
  const found: { name: string; begin: { from: number; to: number }; end: { from: number; to: number } }[] = []
  for (const m of uncomment(text).matchAll(/\\(begin|end)\{([^{}]*)\}/g)) {
    const to = m.index + m[0].length - 1
    const place = { name: m[2], from: to - m[2].length, to }
    if (m[1] === 'begin') { open.push(place); continue }
    // one left open does not hide the ones around it
    const at = open.findLastIndex((begin) => begin.name === m[2])
    if (at < 0) continue
    found.push({ name: m[2], begin: open[at], end: place })
    open.length = at
  }
  return found
}

/** F2 in the name of an environment selects both of its names, so typing changes them together. */
const renameEnvironment: Command = (view) => {
  const { head } = view.state.selection.main
  const env = environmentsIn(view.state.doc.toString()).find(({ begin, end }) => [begin, end].some((place) => head >= place.from && head <= place.to))
  if (!env) return false
  view.dispatch({ selection: EditorSelection.create([env.begin, env.end].map((place) => EditorSelection.range(place.from, place.to)), head <= env.begin.to ? 0 : 1) })
  return true
}

/** Puts the selected lines in an environment, with a cursor in both of its names. */
export const wrapInEnvironment: Command = (view) => {
  const { state } = view
  const { main } = state.selection
  const from = state.doc.lineAt(main.from).from
  // a selection that ends at the start of a line does not mean that line
  const to = state.doc.lineAt(main.empty ? main.to : Math.max(main.from, main.to - 1)).to
  const indent = /^\s*/.exec(state.sliceDoc(from, to))![0]
  const inside = state.sliceDoc(from, to).split('\n').map((line) => (line.trim() ? `  ${line}` : line)).join('\n')
  const begin = `${indent}\\begin{`
  const end = `}\n${inside}\n${indent}\\end{`
  view.dispatch({
    changes: { from, to, insert: `${begin}${end}}` },
    selection: EditorSelection.create([EditorSelection.cursor(from + begin.length), EditorSelection.cursor(from + begin.length + end.length)], 0),
    scrollIntoView: true,
  })
  view.focus()
  return true
}

const TABLES = /^(tabular[xy*]?|longtable|array|align(ed|at)?|eqnarray|cases|split|[pbBvV]?(small)?matrix)\*?$/
/** The innermost table or aligned formula around `pos`: from after its \begin{...} line to before its \end. */
const tableAt = (state: EditorState, pos: number) => {
  const env = environmentsIn(state.doc.toString()).find(({ name, begin, end }) => TABLES.test(name) && pos >= begin.from && pos <= end.to)
  return env && { from: Math.min(state.doc.lineAt(env.begin.to).to + 1, state.doc.length), to: state.doc.lineAt(env.end.from).from }
}
/** Lines up the & of the table or aligned formula the cursor is in; false when it is in none. */
export const alignColumns: Command = (view) => {
  const table = tableAt(view.state, view.state.selection.main.head)
  if (!table || table.from >= table.to) return false
  const text = view.state.sliceDoc(table.from, table.to)
  const aligned = alignTable(text)
  if (aligned !== text) view.dispatch({ changes: { ...table, insert: aligned } })
  view.focus()
  return true
}

/** Puts cells in place of the selection: as a tabular, or as rows where there is one around already. */
function insertTable(view: EditorView, rows: string[][]) {
  const { from, to } = view.state.selection.main
  const insert = tableAt(view.state, from) ? tableRows(rows) : toTabular(rows)
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true })
  view.focus()
}
/** Makes a tabular of the selected CSV or tab-separated lines; false when they are none. */
export const selectionToTable: Command = (view) => {
  const { from, to } = view.state.selection.main
  const rows = parseCells(view.state.sliceDoc(from, to))
  if (!isTable(rows)) return false
  insertTable(view, rows)
  return true
}
/** Cells copied in a spreadsheet, and a .csv or .tsv file dropped on the text, come in as a tabular. */
const tables = EditorView.domEventHandlers({
  paste(event, view) {
    // a spreadsheet, and only something like it, brings an HTML table along; plain text with tabs is pasted as it is
    if (!/<table/i.test(event.clipboardData?.getData('text/html') ?? '')) return false
    const text = event.clipboardData!.getData('text/plain')
    const rows = text.includes('\t') ? parseCells(text) : []
    if (!isTable(rows)) return false
    insertTable(view, rows)
    event.preventDefault()
    return true
  },
  drop(event, view) {
    const file = [...(event.dataTransfer?.files ?? [])].find((file) => /\.[ct]sv$/i.test(file.name))
    if (!file) return false
    const pos = view.state.doc.lineAt(view.posAtCoords({ x: event.clientX, y: event.clientY }, false)).to
    file.text().then((text) => {
      // Excel starts the file with a byte order mark
      const rows = parseCells(text.replace(/^\uFEFF/, ''))
      if (!isTable(rows)) return
      view.dispatch({ selection: { anchor: Math.min(pos, view.state.doc.length) } })
      insertTable(view, rows)
    })
    event.preventDefault()
    return true
  },
})

/** What the editor asks of the app around it for LaTeX. */
export type TexActions = {
  /** Shows a file at a line. */
  open: (file: string, line: number) => void
  /** Asks for a label's or .bib key's new name and renames it in every file. */
  rename: (kind: 'label' | 'key', name: string) => void
  /** Saves an image in the project; its path for \includegraphics, or undefined when that failed. */
  image: (image: File) => Promise<string | undefined>
}

/** F2 renames the label or .bib key the cursor is on. */
const renameKey = (rename: TexActions['rename'], bib: boolean) =>
  keymap.of([{
    key: 'F2',
    run: ({ state }) => {
      const { head } = state.selection.main
      if (bib) {
        const key = bibKeys(state.doc.toString()).find((key) => head >= key.from && head <= key.to)
        if (key) rename('key', key.name)
        return !!key
      }
      const use = useAt(state, head)
      if (!use || use.kind === 'input' || use.kind === 'graphic') return false
      rename(use.kind === 'cite' ? 'key' : 'label', use.name)
      return true
    },
  }])

/** Images pasted or dropped are saved in the project and put in a figure, its caption selected. */
const images = (save: TexActions['image']) => {
  const insert = async (view: EditorView, files: File[]) => {
    const figures: string[] = []
    for (const file of files) {
      const path = await save(file)
      if (!path) continue
      const label = path.slice(path.lastIndexOf('/') + 1).replace(/\.\w+$/, '')
      const n = figures.length + 1
      figures.push(`\\begin{figure}[htbp]\n\t\\centering\n\t\\includegraphics[width=0.8\\linewidth]{${path}}\n\t\\caption{#{${n}:Caption}}\n\t\\label{fig:${label}}\n\\end{figure}`)
    }
    if (!figures.length) return
    // on lines of their own, without a blank one that would end the paragraph
    const { from, to } = view.state.selection.main
    const before = view.state.sliceDoc(view.state.doc.lineAt(from).from, from).trim() ? '\n' : ''
    const after = view.state.sliceDoc(to, view.state.doc.lineAt(to).to).trim() ? '\n' : ''
    snippet(before + figures.join('\n') + after + '#{}')(view, null, from, to)
    view.focus()
  }
  const imagesIn = (data: DataTransfer | null) => [...(data?.files ?? [])].filter((file) => /^image\/|^application\/pdf$/.test(file.type))
  return EditorView.domEventHandlers({
    paste(event, view) {
      const files = imagesIn(event.clipboardData)
      // text copied from Word or a web page brings a picture of itself along
      if (!files.length || (event.clipboardData!.getData('text/html') && event.clipboardData!.getData('text/plain'))) return false
      insert(view, files)
      event.preventDefault()
      return true
    },
    drop(event, view) {
      const files = imagesIn(event.dataTransfer)
      if (!files.length) return false
      // after the line it is dropped on: the pointer is hardly ever between two sentences
      view.dispatch({ selection: { anchor: view.state.doc.lineAt(view.posAtCoords({ x: event.clientX, y: event.clientY }, false)).to } })
      insert(view, files)
      event.preventDefault()
      return true
    },
  })
}

/** Cites a key at the cursor: in the \cite it is in, else in a new one. */
export function insertCite(view: EditorView, key: string) {
  const { to } = view.state.selection.main
  const line = view.state.doc.lineAt(to)
  const inside = /\\\w*cite\w*\*?(?:\[[^\]]*\])*\{([^{}]*)$/i.exec(line.text.slice(0, to - line.from))
  // after the key the cursor is in or before
  const rest = inside ? /^[^,{}]*/.exec(line.text.slice(to - line.from))![0] : ''
  const insert = !inside ? `\\cite{${key}}` : /(^|,)\s*$/.test(inside[1] + rest) ? key : `,${key}`
  const at = to + rest.length
  view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, scrollIntoView: true })
  view.focus()
}

/** What the editor adds for a .bib file. */
export const bibSupport = (file: string, on: TexActions): Extension => [checks(file), renameKey(on.rename, true)]

/** Everything the editor adds for a .tex file. */
export const texSupport = (file: string, on: TexActions): Extension => [
  EditorView.contentAttributes.of({ spellcheck: 'true', autocorrect: 'off', autocapitalize: 'off' }),
  spelling,
  uses,
  hovers,
  jumps(on.open),
  checks(file),
  mathPreview,
  environments,
  renameKey(on.rename, false),
  tables,
  images(on.image),
  // Cmd+B without a selection still shows or hides the file list
  Prec.high(keymap.of([{ key: 'Mod-b', run: wrapIn('textbf', true) }, { key: 'Mod-i', run: wrapIn('emph', false) }, { key: 'F2', run: renameEnvironment }, { key: 'Mod-Shift-e', run: wrapInEnvironment }, { key: 'Mod-Shift-a', run: alignColumns }])),
]

export const texLanguageData = { autocomplete: texCompletions, closeBrackets: { brackets: ['(', '[', '{', '$'] } }
