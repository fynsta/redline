// What is wrong with LaTeX text, or still to do in it: for the marks in the editor, the to-do list and the check before handing in.
// The browser runs this too: no node: imports.
import { bibField, bibKeys, fileExists, lineOf, prose, uncomment, type TexNames, type TexUse } from './text.ts'

/** `hint`: nothing is wrong with it, it is only not needed. */
export type Finding = { from: number; to: number; severity: 'warning' | 'hint'; message: string }
const finding = (severity: Finding['severity']) => ({ from, to }: { from: number; to: number }, message: string): Finding => ({ from, to, severity, message })
const warn = finding('warning')
const unused = finding('hint')

/** What is wrong with the names in a .tex file: undefined, defined twice, of a file that is not there, or never used. `found`: its `texUses`. */
export function checkTex(file: string, found: TexUse[], names: TexNames): Finding[] {
  // what the open file defines and uses counts before it is saved
  const mine = found.filter((use) => use.kind === 'label')
  const others = names.labels.filter((label) => label.file !== file)
  const labels = new Set([...others, ...mine].map((label) => label.name))
  const refs = new Set([...names.refs, ...found.filter((use) => use.kind === 'ref').map((use) => use.name)])
  const keys = new Set(names.keys.map((key) => key.name))
  return found.flatMap((use) => {
    const { kind, name } = use
    if (kind === 'ref') return labels.has(name) ? [] : warn(use, `No \\label{${name}} in the project`)
    // a project whose bibliography is outside it has no keys to check against
    if (kind === 'cite') return name === '*' || !keys.size || keys.has(name) ? [] : warn(use, `No entry ${name} in the project's .bib files`)
    if (kind !== 'label') return fileExists(use, names) ? [] : warn(use, `No file ${name} in the project`)
    // two documents of one project may each have the label
    const twin = names.document.includes(file) ? others.find((label) => label.name === name && names.document.includes(label.file)) : undefined
    if (twin) return warn(use, `${name} is also a label in ${twin.file}:${twin.line}: a reference to it goes to only one of them`)
    if (mine.filter((label) => label.name === name).length > 1) return warn(use, `${name} is a label twice in this file: a reference to it goes to only one of them`)
    return refs.has(name) ? [] : unused(use, 'Nothing refers to this label')
  })
}

/** Entries of a .bib file that are there twice or never cited. */
export function checkBib(file: string, text: string, { cites, keys }: TexNames): Finding[] {
  const mine = bibKeys(text)
  return mine.flatMap((key) => {
    const twin = keys.find((other) => other.name === key.name && other.file !== file)
    if (twin) return warn(key, `${key.name} is also an entry in ${twin.file}:${twin.line}`)
    if (mine.filter((other) => other.name === key.name).length > 1) return warn(key, `${key.name} is an entry twice in this file`)
    // a .bib file on its own cites nothing: that says nothing about its entries
    return !cites.length || cites.includes('*') || cites.includes(key.name) ? [] : unused(key, 'Nothing cites this entry')
  })
}

/** The notes to come back to in LaTeX: \todo{...}, and comments that start with TODO, FIXME or XXX. */
export function todosIn(text: string) {
  const line = lineOf(text)
  const notes = [
    // [^{}] and one level of braces inside: \todo{see \cite{x}}
    ...uncomment(text).matchAll(/\\(?:todo|fixme)\*?(?:\[[^\]]*\])?\{((?:[^{}]|\{[^{}]*\})*)\}/g),
    ...text.matchAll(/(?<!\\)%+[ \t]*(?:TODO|FIXME|XXX)\b[ \t:]*(.*)$/gm),
  ]
  return notes.sort((a, b) => a.index - b.index).map((m) => ({ line: line(m.index), text: m[1].replace(/\s+/g, ' ').trim() || 'To do' }))
}

export type Issue = { file: string; line: number; message: string }

/** Figures and tables that the text never refers to. `refs`: every label a reference names. */
export function unmentioned(file: string, text: string, refs: string[]): Issue[] {
  const line = lineOf(text)
  return [...uncomment(text).matchAll(/\\begin\{(figure|table)(\*?)\}([\s\S]*?)\\end\{\1\2\}/g)].flatMap((m) => {
    const labels = [...m[3].matchAll(/\\label\{([^}]+)\}/g)].map((label) => label[1].trim())
    if (labels.some((label) => refs.includes(label))) return []
    return { file, line: line(m.index), message: labels.length ? `The text never refers to this ${m[1]} (${labels[0]})` : `This ${m[1]} has no \\label, so the text cannot refer to it` }
  })
}

/** Entries among `cited` that lack what every reference list shows. */
export function thinEntries(file: string, bib: string, cited: string[]): Issue[] {
  const line = lineOf(bib)
  const keys = bibKeys(bib)
  return keys.flatMap(({ name, at }, i) => {
    const entry = bib.slice(at, keys[i + 1]?.at)
    // what an entry leaves out it may take from the one it names
    if (!(cited.includes(name) || cited.includes('*')) || bibField(entry, 'crossref')) return []
    const missing = [['author', 'editor', 'organization', 'institution', 'key'], ['title'], ['year', 'date']].filter((fields) => !fields.some((field) => bibField(entry, field))).map(([field]) => field)
    return missing.length ? { file, line: line(at), message: `${name} has no ${missing.join(' and no ')}` } : []
  })
}

// said twice on purpose, in English and German
const DOUBLED = /^(that|had|die|der|das|sie)$/i
// two words that mean something else than the one they make up
const APART = /^(may be|every ?day|some ?time|some ?times|any ?one|any ?way|every ?one|every ?thing|some ?one|all ?ready|all ?together)$/

/**
 * Slips in the wording: a word twice in a row, one word spelled in two ways, and an acronym used before it is explained.
 * `files` in reading order.
 * shortcut: a file \input in the middle of another counts as read after it, which can misplace an acronym; walk the text as texOutline does if that bites
 */
export function wording(files: { file: string; text: string }[]): Issue[] {
  const issues: Issue[] = []
  type Place = { file: string; line: number }
  /** By what the spellings of a word have in common: each spelling's places. */
  const spellings = new Map<string, Map<string, Place[]>>()
  /** Pairs of words, which count only where they are also written as one. */
  const pairs: [joined: string, shown: string, place: Place][] = []
  const first = new Map<string, Place>()
  const explained = new Map<string, Place>()
  const seen = (key: string, spelling: string, place: Place) => {
    if (!spellings.has(key)) spellings.set(key, new Map())
    const places = spellings.get(key)!
    places.set(spelling, [...(places.get(spelling) ?? []), place])
  }
  // colour and color, analyse and analyze, organisation and organization
  const british = (word: string) => (word.length < 6 ? word : word.replace(/our/g, 'or').replace(/ys(e[ds]?|ing)$/, 'yz$1').replace(/is(e[ds]?|ing|ations?)$/, 'iz$1'))

  for (const { file, text } of files) {
    const plain = prose(text)
    const line = lineOf(plain)
    for (const m of plain.matchAll(/(?<![\p{L}\p{N}-])(\p{L}+)(?:[ \t]+|[ \t]*\n[ \t]*)\1(?![\p{L}\p{N}-])/giu)) {
      if (!DOUBLED.test(m[1])) issues.push({ file, line: line(m.index), message: `“${m[1]}” twice in a row` })
    }
    const words = [...plain.matchAll(/\p{L}+(?:-\p{L}+)*/gu)]
    words.forEach((m, i) => {
      const word = m[0].toLowerCase()
      const place = { file, line: line(m.index) }
      seen(british(word.replaceAll('-', '')), word, place)
      const next = words[i + 1]
      if (!next || !/^[ \t]*\n?[ \t]*$/.test(plain.slice(m.index + m[0].length, next.index))) return
      const pair = `${word} ${next[0].toLowerCase()}`
      if (word.length > 2 && next[0].length > 2 && !APART.test(pair)) pairs.push([british(pair.replace(' ', '')), pair, place])
    })
    // (ABC) after the long form, or ABC (the long form)
    for (const m of plain.matchAll(/(?<![\p{L}\p{N}-])\p{Lu}{2,}(?=s(?!\p{L})|(?![\p{L}\p{N}]))/gu)) {
      const place = { file, line: line(m.index) }
      if (!first.has(m[0])) first.set(m[0], place)
      const rest = plain.slice(m.index + m[0].length)
      const inParens = plain[m.index - 1] === '(' && /^s?\)/.test(rest)
      if (!explained.has(m[0]) && (inParens || /^s?\s\(\p{L}+[ -]\p{L}/u.test(rest))) explained.set(m[0], place)
    }
  }
  // "data set" is a second spelling only of a "dataset" that is there; "well known" beside "well-known" is grammar
  const solid = new Set([...spellings].filter(([, forms]) => [...forms.keys()].some((form) => !form.includes('-'))).map(([key]) => key))
  for (const [key, pair, place] of pairs) if (solid.has(key)) seen(key, pair, place)
  for (const forms of spellings.values()) {
    if (forms.size < 2) continue
    const [[usual, most], ...rest] = [...forms].sort((a, b) => b[1].length - a[1].length)
    for (const [form, places] of rest) for (const place of places) issues.push({ ...place, message: `“${form}” here, “${usual}” ${most.length === 1 ? 'once' : `${most.length} times`} elsewhere` })
  }
  for (const [name, at] of explained) {
    const use = first.get(name)!
    if (use.file !== at.file || use.line !== at.line) issues.push({ ...use, message: `${name} is used here before it is explained in ${at.file}:${at.line}` })
  }
  const order = new Map(files.map(({ file }, i) => [file, i]))
  return issues.sort((a, b) => order.get(a.file)! - order.get(b.file)! || a.line - b.line)
}
