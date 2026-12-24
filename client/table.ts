// Tables in LaTeX: cells from a spreadsheet or a CSV made into a tabular, and the columns of one lined up.

/** Text as LaTeX prints it. */
const escape = (text: string) =>
  text.replace(/[\\&%$#_{}~^]/g, (c) => ({ '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' })[c] ?? `\\${c}`)

/** The cells of tab-separated text or a CSV, quotes and line breaks inside quotes included. */
export function parseCells(text: string): string[][] {
  // the first line tells: a tab, else whichever of ; and , it has more of (a German Excel writes ;)
  const first = text.split('\n')[0]
  const count = (c: string) => first.split(c).length
  const separator = first.includes('\t') ? '\t' : count(';') > count(',') ? ';' : ','
  const rows: string[][] = [[]]
  const cell = new RegExp(String.raw`(?:"((?:[^"]|"")*)"|([^${separator}\r\n]*))(${separator}|\r?\n|$)`, 'y')
  while (cell.lastIndex < text.length) {
    const m = cell.exec(text)
    // a quote in the middle of nowhere: not a table
    if (!m) return []
    rows.at(-1)!.push((m[1]?.replaceAll('""', '"') ?? m[2]).replace(/\s+/g, ' ').trim())
    if (m[3] !== separator) { if (cell.lastIndex < text.length) rows.push([]) }
    else if (cell.lastIndex === text.length) rows.at(-1)!.push('')
  }
  return rows.filter((row) => row.some(Boolean))
}

/** Whether these cells are a table rather than a sentence with a comma in it. */
export const isTable = (rows: string[][]) => rows.length > 0 && rows[0].length > 1 && rows.every((row) => row.length === rows[0].length)

const isNumber = (cell: string) => /^[-+–−]?[\d.,\s]*\d\s*[%€$]?$/.test(cell)

/** Rows of a tabular, the columns lined up. */
export const tableRows = (rows: string[][]) => alignTable(rows.map((row) => `${row.map(escape).join(' & ')} \\\\`).join('\n'))

/** A tabular with the first row as its head; columns of numbers go to the right. */
export function toTabular(rows: string[][]) {
  const spec = rows[0].map((_, i) => (rows.length > 1 && rows.slice(1).every((row) => !row[i] || isNumber(row[i])) ? 'r' : 'l')).join('')
  const [head, ...body] = tableRows(rows).split('\n')
  const inside = ['\\hline', head, '\\hline', ...body, '\\hline'].map((line) => `\t${line}`)
  return [`\\begin{tabular}{${spec}}`, ...inside, '\\end{tabular}'].join('\n')
}

/** The cells of a line, split at each & that is not escaped or inside braces. */
function cellsOf(line: string) {
  const cells = ['']
  let depth = 0
  for (const [part] of line.matchAll(/\\[\s\S]|[\s\S]/g)) {
    if (part === '{') depth++
    if (part === '}') depth--
    if (part === '&' && !depth) cells.push('')
    else cells[cells.length - 1] += part
  }
  return cells.map((cell) => cell.trim())
}

/** `text` with its & under each other. Lines without one, commented ones and those with \multicolumn stay as they are. */
export function alignTable(text: string) {
  const lines = text.split('\n').map((line) => {
    if (/^\s*%|\\multicolumn/.test(line)) return { line }
    // the \\ that ends the row, with its space and what follows it, keeps out of the widths
    const end = /\s*(\\\\(?:\[[^\]]*\])?[^&]*)$/.exec(line)
    const cells = cellsOf(end ? line.slice(0, end.index) : line)
    return cells.length < 2 ? { line } : { line, indent: /^\s*/.exec(line)![0], cells, end: end?.[1] ?? '' }
  })
  const widths: number[] = []
  for (const { cells = [] } of lines) cells.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, cell.length) })
  return lines.map(({ line, indent, cells, end }) => (cells ? (indent + cells.map((cell, i) => cell.padEnd(end || i < cells.length - 1 ? widths[i] : 0)).join(' & ') + (end ? ` ${end}` : '')).trimEnd() : line)).join('\n')
}
