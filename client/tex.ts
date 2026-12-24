// What the editor adds for LaTeX: completion, hovers and Cmd-click on references, checks, a math preview, spell
// checking of the prose only, folding of environments, $ closing, and Cmd+B / Cmd+I.
import katex from 'katex'
import { EditorSelection, Prec, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state'
import { Decoration, EditorView, hoverTooltip, keymap, showTooltip, type Command, type DecorationSet, type Tooltip } from '@codemirror/view'
import { foldService } from '@codemirror/language'
import { forceLinting, linter, type Diagnostic } from '@codemirror/lint'
import { isCite, isRef, known, projectNames, texCompletions } from './complete.ts'

/** A command's argument, or the one name of a comma list in it, that holds `pos`: \cite{a,|b} gives b. */
function argAt(state: EditorState, pos: number) {
  const line = state.doc.lineAt(pos)
  for (const m of line.text.matchAll(/\\([A-Za-z]+)\*?(?:\[[^\]]*\])*\{([^}]*)\}/g)) {
    const open = line.from + m.index + m[0].length - m[2].length - 1
    if (pos <= open || pos > open + m[2].length + 1) continue
    let from = open + 1
    for (const part of m[2].split(',')) {
      const to = from + part.length
      if (pos >= from && pos <= to) return { command: m[1], name: part.trim(), from, to }
      from = to + 1
    }
  }
  return null
}

/** Where a name in a \ref or \cite is defined, with what to show about it; undefined when it is nowhere. */
function lookup(command: string, name: string) {
  if (isRef(command)) {
    const label = known.names.labels.find((l) => l.name === name)
    return label && { file: label.file, line: label.line, text: label.context }
  }
  if (isCite(command)) {
    const key = known.names.keys.find((k) => k.name === name)
    return key && { file: key.file, line: key.line, text: key.info || key.name }
  }
}

let rootFolder: Promise<string> | undefined
/** The project path of the file an \input or \include names: LaTeX reads it from the root's folder. */
const inputFile = async (arg: string) => {
  rootFolder ??= fetch('/api/tex-root').then((r) => r.json()).then(({ root }) => (root?.includes('/') ? root.slice(0, root.lastIndexOf('/') + 1) : ''), () => '')
  return (await rootFolder) + arg.replace(/\.tex$/, '') + '.tex'
}

const hovers = hoverTooltip((view, pos) => {
  const arg = argAt(view.state, pos)
  if (!arg || !(isRef(arg.command) || isCite(arg.command)) || !arg.name) return null
  const found = lookup(arg.command, arg.name)
  return {
    pos: arg.from,
    end: arg.to,
    create() {
      const dom = document.createElement('div')
      dom.className = 'rl-texhover'
      const where = dom.appendChild(document.createElement('small'))
      where.textContent = found ? `${found.file}:${found.line} · ${navigator.platform.includes('Mac') ? '⌘' : 'Ctrl+'}click to open` : 'Not defined anywhere in the project'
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
      const arg = pos == null ? null : argAt(view.state, pos)
      if (!arg?.name) return false
      if (arg.command === 'input' || arg.command === 'include') inputFile(arg.name).then((file) => open(file, 1))
      else {
        const found = lookup(arg.command, arg.name)
        if (!found) return false
        open(found.file, found.line)
      }
      event.preventDefault()
      return true
    },
  })

/** The last build's errors and warnings in the open file, carried along as the text changes until the next build. */
const setIssues = StateEffect.define<Diagnostic[]>()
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

/** \ref's to labels and \cite's of keys that are nowhere in the project. */
function undefinedNames(state: EditorState): Diagnostic[] {
  const text = state.doc.toString()
  // labels of this file count before it is saved
  const labels = new Set([...known.names.labels.map((l) => l.name), ...[...text.matchAll(/\\label\{([^}]+)\}/g)].map((m) => m[1].trim())])
  const keys = new Set(known.names.keys.map((k) => k.name))
  const found: Diagnostic[] = []
  for (const m of text.matchAll(/\\([A-Za-z]+)\*?(?:\[[^\]]*\])*\{([^}]*)\}/g)) {
    const ref = isRef(m[1])
    // a project whose bibliography is outside it has no keys to check against
    if (!ref && !(isCite(m[1]) && keys.size)) continue
    let from = m.index + m[0].length - m[2].length - 1
    for (const part of m[2].split(',')) {
      const name = part.trim()
      if (name && name !== '*' && !(ref ? labels : keys).has(name)) {
        const start = from + part.indexOf(name)
        found.push({ from: start, to: start + name.length, severity: 'warning', message: ref ? `No \\label{${name}} in the project` : `No entry ${name} in the project's .bib files`, source: 'LaTeX' })
      }
      from += part.length + 1
    }
  }
  return found
}

const checks = linter(async (view) => {
  await projectNames()
  return [...view.state.field(buildIssues), ...(known.loaded ? undefinedNames(view.state) : [])]
}, { delay: 500 })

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
    String.raw`\\(?:label|\w*ref|[cC]ref|\w*cite\w*|begin|end|usepackage|documentclass|input|include|includegraphics|bibliography\w*|url|href|(?:re)?newcommand|newenvironment|ref)\*?(?:\[[^\]]*\])*\{[^}]*\}`,
    String.raw`\\[A-Za-z@]+\*?`,
  ].join('|'),
  'g',
)
const noSpell = Decoration.mark({ attributes: { spellcheck: 'false' } })
/** The marks for from..to, which starts at the start of a line. */
const skipSpelling = (state: EditorState, from: number, to: number) =>
  [...state.sliceDoc(from, to).matchAll(NO_SPELL)].filter((m) => m[0]).map((m) => noSpell.range(from + m.index, from + m.index + m[0].length))
/** The paragraph around from..to, out to the blank lines on either side. */
function paragraphAround(state: EditorState, from: number, to: number) {
  let start = state.doc.lineAt(from)
  let end = state.doc.lineAt(to)
  while (start.number > 1 && start.text.trim()) start = state.doc.line(start.number - 1)
  while (end.number < state.doc.lines && end.text.trim()) end = state.doc.line(end.number + 1)
  return { from: start.from, to: end.to }
}
/** Marks what the spell checker skips; an edit rescans only the paragraphs it touches. */
export const spelling = StateField.define<DecorationSet>({
  create: (state) => Decoration.set(skipSpelling(state, 0, state.doc.length)),
  update(marks, transaction) {
    if (!transaction.docChanged) return marks
    marks = marks.map(transaction.changes)
    transaction.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      const { from, to } = paragraphAround(transaction.state, fromB, toB)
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

/** Everything the editor adds for a .tex file; `open` shows a file at a line. */
export const texSupport = (open: (file: string, line: number) => void): Extension => [
  EditorView.contentAttributes.of({ spellcheck: 'true', autocorrect: 'off', autocapitalize: 'off' }),
  spelling,
  hovers,
  jumps(open),
  checks,
  mathPreview,
  environments,
  // Cmd+B without a selection still shows or hides the file list
  Prec.high(keymap.of([{ key: 'Mod-b', run: wrapIn('textbf', true) }, { key: 'Mod-i', run: wrapIn('emph', false) }])),
  EditorView.updateListener.of((update) => { if (update.docChanged) projectNames() }),
]

export const texLanguageData = { autocomplete: texCompletions, closeBrackets: { brackets: ['(', '[', '{', '$'] } }
