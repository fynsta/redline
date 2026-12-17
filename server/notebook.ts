// A Jupyter notebook as one text: each cell is a marker line followed by its source. Outputs stay in the file.
// No Node imports: the client uses the markers too.

export const isNotebook = (file: string) => /\.ipynb$/i.test(file)
export const CELL = /^# %% \[(markdown|code|raw)\]$/
export const marker = (type: string) => `# %% [${type}]`

export const sourceOf = (cell: any): string => (Array.isArray(cell.source) ? cell.source.join('') : cell.source ?? '')

export const parse = (raw: string): any => (raw.trim() ? JSON.parse(raw) : { cells: [], metadata: {}, nbformat: 4, nbformat_minor: 5 })
/** As Jupyter writes it, so a save changes only the lines of the cells that changed. */
export const serialize = (notebook: any) => JSON.stringify(notebook, null, 1) + '\n'

// a source line that reads like a marker is shown with a backslash after it, and a line shown so loses one when saved
const LIKE_MARKER = /^# %% \[(markdown|code|raw)\]\\*$/gm
/** A cell's source as the text holds it. */
export const shownSource = (cell: any) => sourceOf(cell).replace(LIKE_MARKER, '$&\\')

export const toText = (notebook: any): string => notebook.cells.map((cell: any) => `${marker(cell.cell_type)}\n${shownSource(cell)}`).join('\n')

/** Index of the cell that holds the end of `before`, the text up to the cursor; -1 above the first marker. */
export const cellAt = (before: string) => before.split('\n').filter((line) => CELL.test(line)).length - 1

const newId = () => crypto.randomUUID().slice(0, 8)
/** Gives every cell an id, which makes the notebook one of format 4.5, as Jupyter does when it saves one; true if any was missing. */
export function giveIds(notebook: any): boolean {
  const without = notebook.cells.filter((cell: any) => !cell.id)
  for (const cell of without) cell.id = newId()
  if (without.length) notebook.nbformat_minor = Math.max(notebook.nbformat_minor ?? 0, 5)
  return without.length > 0
}

type Like = { type: string; source: string }
/**
 * For each wanted cell, the index of the old cell it continues, or -1. A cell that reads the same pairs wherever it
 * stood, so a moved cell keeps its outputs; if as many are then left on both sides, those pair in order: edited cells.
 * Old cells from `live` on are ones removed earlier, which only pair when they read the same (an undone delete).
 */
export function pair(old: Like[], wanted: Like[], live = old.length): number[] {
  const same = (a: Like, b: Like) => a.type === b.type && a.source === b.source
  const free = new Set(old.keys())
  const take = (index: number) => (free.delete(index), index)
  // the same place first: of two cells that read the same, each keeps its own
  const pairs = wanted.map((want, index) => (index < live && same(old[index], want) ? take(index) : -1))
  wanted.forEach((want, index) => {
    if (pairs[index] < 0) pairs[index] = take([...free].find((candidate) => same(old[candidate], want)) ?? -1)
  })
  const left = [...free].filter((index) => index < live)
  const open = pairs.flatMap((found, index) => (found < 0 ? [index] : []))
  if (left.length === open.length) open.forEach((index, nth) => { if (old[left[nth]].type === wanted[index].type) pairs[index] = left[nth] })
  return pairs
}

/** The cells that `text` holds. */
export function cellsOf(text: string): Like[] {
  const cells: { type: string; lines: string[] }[] = []
  for (const line of text.split('\n')) {
    const type = CELL.exec(line)?.[1]
    if (type) cells.push({ type, lines: [] })
    // text above the first marker, as in a new file
    else if (!cells.length) cells.push({ type: 'markdown', lines: [line] })
    else cells.at(-1)!.lines.push(line)
  }
  return text ? cells.map((cell) => ({ type: cell.type, source: cell.lines.join('\n').replace(LIKE_MARKER, (line) => line.slice(0, -1)) })) : []
}

const ATTIC_CELLS = 50
/**
 * The notebook with its cells' sources taken from `text`. A cell that is still there keeps its outputs, id and metadata;
 * `attic` holds cells removed earlier, for one that comes back, and is left holding those this text removes.
 */
export function fromText(text: string, notebook: any, attic: any[] = []): any {
  const old: any[] = [...notebook.cells, ...attic]
  const wanted = cellsOf(text)
  const pairs = pair(old.map((cell) => ({ type: cell.cell_type, source: sourceOf(cell) })), wanted, notebook.cells.length)
  const cells = wanted.map((want, index) => {
    const found = old[pairs[index]]
    if (found && sourceOf(found) === want.source) return found
    const source = want.source.split(/(?<=\n)/)
    if (found) return { ...found, source }
    return {
      cell_type: want.type,
      ...(notebook.nbformat === 4 && notebook.nbformat_minor >= 5 ? { id: newId() } : {}),
      metadata: {},
      source,
      ...(want.type === 'code' ? { execution_count: null, outputs: [] } : {}),
    }
  })
  // only cells with outputs are worth keeping, and only the latest
  attic.splice(0, attic.length, ...old.filter((cell, index) => cell.outputs?.length && !pairs.includes(index)).slice(-ATTIC_CELLS))
  return { ...notebook, cells }
}
