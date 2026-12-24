// LaTeX preview: latexmk into a build folder outside the project, and SyncTeX between source and PDF.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { project, state, build, changed, tree, abs, perFile } from './store.ts'
import { includeArgs, warningsIn } from './text.ts'

const BUILD_TIMEOUT_MS = 5 * 60 * 1000
// only gathers the files one action writes together; the pause after typing is the client's
const DEBOUNCE_MS = 50
// read at \begin{document} if it exists: how a build is narrowed to one chapter without touching the source
const ONLY_FILE = 'redline-only'
// light PDF compression: the preview is read from disk, and heavier compression costs 0.4 s a build
const FORMAT_SETUP = `\\pdfcompresslevel=1 \\pdfobjcompresslevel=0 \\AtBeginDocument{\\InputIfFileExists{${ONLY_FILE}}{}{}}\\input`
// what a chapter build does not take over from the whole build's folder
const NOT_SEEDED = /\.(pdf|synctex\.gz|log|fls|fdb_latexmk|blg)$/

/** Build folder of the whole document; each chapter built alone has its own beside it, named after the chapter. */
export const buildDir = () => path.join(os.homedir(), '.redline', 'build', createHash('sha1').update(project.root).digest('hex').slice(0, 12))
/** Folder of the build the preview shows; the whole document's until a build says otherwise. */
let shownDir = ''

const isRoot = perFile((file) => /^[^%\n]*\\documentclass/m.test(fs.readFileSync(abs(file), 'utf8')))
/** The .tex file with \documentclass: the setting, else thesis.tex or main.tex, else the first found. */
export function texRoot(): string | null {
  // one that has been deleted since would leave every build and what waits for it hanging
  if (state.settings.texRoot && fs.existsSync(abs(state.settings.texRoot))) return state.settings.texRoot
  const roots = tree().filter((file) => file.endsWith('.tex') && isRoot(file))
  return roots.find((file) => /(^|\/)(thesis|main)\.tex$/.test(file)) ?? roots[0] ?? null
}

export function pdfPath(): string | null {
  const root = texRoot()
  return root && path.join(shownDir || buildDir(), path.basename(root, '.tex') + '.pdf')
}

/** The files the root \include's: the argument as written, and the project-relative file. */
function includedChapters(root: string): { arg: string; file: string }[] {
  const folder = path.dirname(abs(root))
  return includeArgs(fs.readFileSync(abs(root), 'utf8')).map((arg) => ({
    arg,
    file: path.relative(project.root, path.join(folder, arg.replace(/\.tex$/, '') + '.tex')),
  }))
}

/** The chapter a chapter-only build shows: the \include'd file opened last. */
let chapterInView = ''

/** Tells the preview which file the browser has open. */
export function setFocus(file: string) {
  const root = texRoot()
  if (!root || file === chapterInView || !includedChapters(root).some((chapter) => chapter.file === file)) return
  chapterInView = file
  if (state.settings.chapterOnly) scheduleBuild(false)
}

export const run = (command: string, args: string[], cwd: string, timeout = 30000, env: Record<string, string> = {}) =>
  new Promise<{ ok: boolean; out: string; stdout: string }>((resolve) =>
    // TeX breaks its output lines at 79 characters, which would cut errors, warnings and long paths
    execFile(command, args, { cwd, timeout, maxBuffer: 64 << 20, env: { ...process.env, max_print_line: '10000', ...env } }, (error, stdout, stderr) => resolve({ ok: !error, out: stdout + stderr, stdout })),
  )

/** What a format is built from: the root's text before \begin{document}, and how the format is set up. */
const preambleHash = (preamble: string) => createHash('sha1').update(FORMAT_SETUP + preamble).digest('hex')
/** The files a TeX run read, from its .fls record. */
const inputsOf = (fls: string, cwd: string) => [...fs.readFileSync(fls, 'utf8').matchAll(/^INPUT (.+)$/gm)].map((m) => path.resolve(cwd, m[1]))
/**
 * What the format reads at \begin{document} to build only the chapters `args`. \includeonly itself: the kernel compares
 * file names in a form only it produces. biblatex's bibliography is not printed: that is a third of a pass, and the
 * citations in the text do not need it.
 */
const onlyChapters = (args: string[]) => `\\includeonly{${args.join(',')}}\n\\ifdefined\\printbibliography\\renewcommand\\printbibliography[1][]{}\\fi\n`

/** Preambles whose format failed where a plain build worked, by hash. */
const unusablePreambles = new Set<string>()
/** Hash of the preamble whose format has produced a PDF. */
let provenPreamble = ''

/**
 * The preamble compiled once into a TeX format (mylatexformat), so a build starts at \begin{document}.
 * Rebuilt when the preamble's text or a file it loads changes. Null when there is none to use.
 */
async function preambleFormat(root: string, cwd: string, out: string): Promise<{ dir: string; name: string; hash: string } | null> {
  const [preamble, body] = fs.readFileSync(abs(root), 'utf8').split('\\begin{document}')
  if (body === undefined) return null
  const hash = preambleHash(preamble)
  if (unusablePreambles.has(hash)) return null
  const dir = path.join(out, 'preamble')
  const name = path.basename(root, '.tex')
  const format = path.join(dir, name)
  const builtFor = fs.existsSync(`${format}.hash`) ? fs.readFileSync(`${format}.hash`, 'utf8') : ''
  const builtAt = builtFor === hash && fs.existsSync(`${format}.fmt`) ? fs.statSync(`${format}.fmt`).mtimeMs : 0
  // every file the format read, packages included; the root itself is covered by the hash
  const loaded = builtAt ? inputsOf(`${format}.fls`, cwd) : []
  const fresh = builtAt && loaded.every((file) => file === abs(root) || !fs.existsSync(file) || fs.statSync(file).mtimeMs <= builtAt)
  if (!fresh) {
    fs.mkdirSync(dir, { recursive: true })
    const { ok } = await run(
      'pdflatex',
      ['-ini', '-interaction=nonstopmode', '-recorder', `-output-directory=${dir}`, `-jobname=${name}`, '&pdflatex', FORMAT_SETUP, 'mylatexformat.ltx', path.basename(root)],
      cwd,
      BUILD_TIMEOUT_MS,
    )
    if (!ok) {
      unusablePreambles.add(hash)
      return null
    }
    fs.writeFileSync(`${format}.hash`, hash)
  }
  return { dir, name, hash }
}

let timer: NodeJS.Timeout | undefined
let building = false
let again = false
/** Whole-document builds that succeeded since the server started. */
let wholeBuilds = 0
/** Per chapter folder, the count of whole builds at which it last took over their aux files. */
const seeded = new Map<string, number>()
/** Counts the builds asked for because something changed. */
let changes = 0
/** Per chapter folder, the count of changes its PDF is built from. */
const builtFrom = new Map<string, number>()
/** Downloads waiting for the next whole-document build, which a chapter-only preview would otherwise skip. */
const wholeWaiters: ((pdf: string | null) => void)[] = []

/** The whole document's PDF, built first when it lags behind the source; null when that build fails. */
export function wholePdf(): Promise<string | null> {
  const root = texRoot()
  if (!root) return Promise.resolve(null)
  const pdf = path.join(buildDir(), path.basename(root, '.tex') + '.pdf')
  if (!building && builtFrom.get(buildDir()) === changes && fs.existsSync(pdf)) return Promise.resolve(pdf)
  const waiting = new Promise<string | null>((resolve) => wholeWaiters.push(resolve))
  scheduleBuild(false)
  return waiting
}

/** The whole document built as it is now: whether that worked, what its log warns of, and the project files it read. */
export async function wholeBuild() {
  const root = texRoot()
  if (!root) throw new Error('The project has no LaTeX document')
  const pdf = await wholePdf()
  const cwd = path.dirname(abs(root))
  const name = path.basename(root, '.tex')
  // the preamble's own files are read into its format, not by the build
  const records = [path.join(buildDir(), `${name}.fls`), path.join(buildDir(), 'preamble', `${name}.fls`)].filter((file) => fs.existsSync(file))
  const read = new Set(records.flatMap((file) => inputsOf(file, cwd)).filter((file) => file.startsWith(project.root + path.sep) && fs.existsSync(file)))
  return { root, pdf, warnings: logWarnings(path.join(buildDir(), `${name}.log`), cwd), files: [...read].sort() }
}

/** Builds `tex`, a file outside the project that stands for the root, in its own folder; null when no PDF comes out. */
export async function buildAside(tex: string): Promise<string | null> {
  const out = path.dirname(tex)
  const cwd = path.dirname(abs(texRoot()!))
  const hasRc = ['latexmkrc', '.latexmkrc'].some((name) => fs.existsSync(path.join(cwd, name)))
  await run('latexmk', [...(hasRc ? [] : ['-pdf']), '-interaction=nonstopmode', `-outdir=${out}`, tex], cwd, BUILD_TIMEOUT_MS)
  const pdf = tex.replace(/\.tex$/, '.pdf')
  return fs.existsSync(pdf) ? pdf : null
}

/**
 * Fingerprint of the aux files in a build folder: what a pass leaves for the next one to read.
 * shortcut: aux files only, which carry labels, contents and lists; a package that keeps its own file lags a pass behind until the next change
 */
const carried = (out: string) =>
  (fs.readdirSync(out, { recursive: true }) as string[])
    .filter((file) => file.endsWith('.aux'))
    .sort()
    .map((file) => file + createHash('sha1').update(fs.readFileSync(path.join(out, file))).digest('hex'))
    .join()

/** The `file:line: message` errors in a build's output. A file read from `copies` is named as the project file it stands for. */
function errorsIn(log: string, cwd: string, copies?: string) {
  // not the line that only says the run was fatal
  return [...log.matchAll(/^(\.?\/?[^\n:]+\.\w+):(\d+): (?! ==>)(.+)$/gm)].map((m) => {
    const file = path.resolve(cwd, m[1])
    const stands = copies && file.startsWith(copies + path.sep) ? path.join(cwd, path.relative(copies, file)) : file
    // over a missing file TeX stops with a bare "Emergency stop."; the "! ..." line before it says which file
    const message = m[3] === 'Emergency stop.' ? (log.slice(0, m.index).match(/^! (.+)$/gm)?.at(-1)?.slice(2) ?? m[3]) : m[3]
    return { file: path.relative(project.root, stands), line: Number(m[2]), message }
  })
}

/** The warnings in a TeX run's .log that are about project files, named as the project names them. */
function logWarnings(log: string, cwd: string) {
  if (!fs.existsSync(log)) return []
  return warningsIn(fs.readFileSync(log, 'latin1'))
    .map((warning) => ({ ...warning, file: path.relative(project.root, path.resolve(cwd, warning.file)) }))
    .filter((warning) => !warning.file.startsWith('..') && !path.isAbsolute(warning.file))
}

const TRY_TIMEOUT_MS = 2 * 60 * 1000

/**
 * Builds the document as it would read with `files` (project path → text) in place of those on disk. The project is not touched.
 * Returns the build's errors, none when it went through, and null when the build says nothing about these files.
 */
export async function tryBuild(files: Map<string, string>, id: string): Promise<{ file: string; line: number; message: string }[] | null> {
  const root = texRoot()
  const whole = buildDir()
  if (!root || !fs.existsSync(whole)) return null
  const cwd = path.dirname(abs(root))
  const out = `${whole}-try-${id}`
  // TeX reads a file from the output folder before it looks in the project: the copies go there
  const copies = [...files].map(([file, text]) => ({ from: abs(file), to: path.join(out, path.relative(cwd, abs(file))), text }))
  if (copies.some((copy) => !copy.to.startsWith(out + path.sep))) return null
  try {
    fs.rmSync(out, { recursive: true, force: true })
    // the whole build's aux files: one pass is enough, and the references and citations are there
    fs.cpSync(whole, out, { recursive: true, filter: (from) => from !== path.join(whole, 'preamble') && !NOT_SEEDED.test(from) })
    for (const copy of copies) {
      fs.mkdirSync(path.dirname(copy.to), { recursive: true })
      fs.writeFileSync(copy.to, copy.text)
    }
    const hasRc = ['latexmkrc', '.latexmkrc'].some((name) => fs.existsSync(path.join(cwd, name)))
    const name = path.basename(root, '.tex')
    const formatDir = path.join(whole, 'preamble')
    // The preview's format, once it has produced a PDF, and never rebuilt here. It holds the preamble as it was built:
    // an edit to the preamble, or to a file the preamble loads, needs a build that reads them anew
    const preamble = (files.get(root) ?? fs.readFileSync(abs(root), 'utf8')).split('\\begin{document}')[0]
    const format =
      !hasRc &&
      state.settings.precompilePreamble &&
      preambleHash(preamble) === provenPreamble &&
      !inputsOf(path.join(formatDir, `${name}.fls`), cwd).some((file) => file !== abs(root) && copies.some((copy) => copy.from === file))
    // LaTeX looks a file up before it reads it, and that lookup knows no output folder: it finds the copies through TEXINPUTS
    const env = { TEXINPUTS: out + path.delimiter + (process.env.TEXINPUTS ?? '') + path.delimiter }
    let result: { ok: boolean; out: string }
    if (format) {
      // when every edit is in a chapter the root \include's, those chapters are enough
      const chapters = includedChapters(root).filter((chapter) => files.has(chapter.file))
      // always written: without it the format would find the preview's own, which may name another chapter
      fs.writeFileSync(path.join(out, `${ONLY_FILE}.tex`), chapters.length === files.size ? onlyChapters(chapters.map((chapter) => chapter.arg)) : '')
      // one pass that writes no PDF: an error shows in the first
      const args = [`-fmt=${name}`, '-draftmode', '-recorder', '-interaction=nonstopmode', '-file-line-error', `-output-directory=${out}`, path.basename(root)]
      result = await run('pdflatex', args, cwd, TRY_TIMEOUT_MS, { ...env, TEXFORMATS: formatDir + path.delimiter })
    } else {
      const args = [...(hasRc ? [] : ['-pdf']), '-interaction=nonstopmode', '-file-line-error', '-bibtex-', `-outdir=${out}`, path.basename(root)]
      result = await run('latexmk', args, cwd, TRY_TIMEOUT_MS, env)
    }
    const { ok, out: log } = result
    if (!ok) {
      // no error with a file and line: a timeout or a missing latexmk, not the edits
      const errors = errorsIn(log, cwd, out)
      return errors.length ? errors : null
    }
    // a file \input with ./ or ../ in front is read from the project all the same, and one the document leaves out is not read
    const read = new Set(inputsOf(path.join(out, `${name}.fls`), cwd))
    return copies.every((copy) => read.has(copy.to) && !read.has(copy.from)) ? [] : null
  } catch {
    return null // the test build is a courtesy: a turn does not fail over it
  } finally {
    fs.rmSync(out, { recursive: true, force: true })
  }
}

/** Asks for a build; `sourceChanged` is false when only the chapter in view is another. */
export function scheduleBuild(sourceChanged = true) {
  if (sourceChanged) changes++
  clearTimeout(timer)
  timer = setTimeout(runBuild, DEBOUNCE_MS)
}

async function runBuild() {
  const root = texRoot()
  if (!root) return
  if (building) { again = true; return }
  building = true
  build.status = 'building'
  changed(false)
  const request = changes
  const whole = buildDir()
  const cwd = path.dirname(abs(root))
  const hasRc = ['latexmkrc', '.latexmkrc'].some((name) => fs.existsSync(path.join(cwd, name)))
  const plain = (out: string) => [...(hasRc ? [] : ['-pdf']), '-synctex=1', '-interaction=nonstopmode', '-file-line-error', `-outdir=${out}`, path.basename(root)]
  // a project's own latexmkrc may pick another engine, which the pdflatex format would not fit
  const preamble = !hasRc && state.settings.precompilePreamble ? await preambleFormat(root, cwd, whole) : null
  // narrowing to a chapter goes through the format's hook
  const chapters = preamble ? includedChapters(root) : []
  const wanted = state.settings.chapterOnly ? chapters.find((chapter) => chapter.file === chapterInView) : undefined
  // a chapter build takes the other chapters' page numbers, labels and the bibliography from a whole build of this run
  // taken at the start: a download that asks later waits for the build after this one
  const waiters = wholeWaiters.splice(0)
  let chapter = wholeBuilds && !waiters.length ? wanted : undefined
  // a folder per chapter: a chapter pass rewrites aux, contents and citation list, which costs the next
  // build of anything else a second pass, and the whole build a biber run
  let out = chapter ? `${whole}-${chapter.arg.replace(/\W+/g, '-')}` : whole
  // \include writes chapters/x.aux, which needs the folder to exist in the build folder
  for (const file of tree()) fs.mkdirSync(path.join(out, path.dirname(path.relative(path.dirname(root), file))), { recursive: true })
  if (chapter && seeded.get(out) !== wholeBuilds) {
    fs.cpSync(whole, out, { recursive: true, filter: (from) => from !== preamble!.dir && !NOT_SEEDED.test(from) })
    seeded.set(out, wholeBuilds)
    builtFrom.delete(out)
  }
  // stays as it is when the chapter's folder is up to date and needs no pass
  let result = { ok: true, out: '' }
  if (preamble) {
    const only = chapter ? onlyChapters([chapter.arg]) : ''
    const onlyFile = path.join(preamble.dir, `${ONLY_FILE}.tex`)
    if (!fs.existsSync(onlyFile) || fs.readFileSync(onlyFile, 'utf8') !== only) fs.writeFileSync(onlyFile, only)
    // the format is found by name through TEXFORMATS: pdflatex -recorder breaks on a format given as a path
    const env = { TEXFORMATS: preamble.dir + path.delimiter, TEXINPUTS: (process.env.TEXINPUTS ?? '') + path.delimiter + preamble.dir }
    if (!chapter) result = await run('latexmk', [`-pdflatex=pdflatex -fmt="${preamble.name}" %O %S`, ...plain(out)], cwd, BUILD_TIMEOUT_MS, env)
    else if (builtFrom.get(out) !== request) {
      // pdflatex itself: biber and the like run only in the whole build, and latexmk's bookkeeping costs 0.2 s a build.
      // Up to three passes, until what a pass leaves for the next one stops changing
      const tex = [`-fmt=${preamble.name}`, '-synctex=1', '-interaction=nonstopmode', '-file-line-error', `-output-directory=${out}`, path.basename(root)]
      for (let pass = 0; pass < 3; pass++) {
        const before = carried(out)
        result = await run('pdflatex', tex, cwd, BUILD_TIMEOUT_MS, env)
        if (!result.ok || carried(out) === before) break
      }
      if (result.ok) builtFrom.set(out, request)
    }
  } else result = await run('latexmk', plain(out), cwd, BUILD_TIMEOUT_MS)
  if (preamble && result.ok) provenPreamble = preamble.hash
  else if (preamble && provenPreamble !== preamble.hash) {
    // a format that has not yet produced a PDF may itself be what fails: a plain build of the whole document tells
    chapter = undefined
    out = whole
    result = await run('latexmk', ['-g', ...plain(out)], cwd, BUILD_TIMEOUT_MS)
    if (result.ok) unusablePreambles.add(preamble.hash)
  }
  const { ok, out: log } = result
  if (ok && !chapter) { wholeBuilds++; builtFrom.set(whole, request) }
  for (const resolve of waiters) resolve(ok && !chapter ? path.join(whole, path.basename(root, '.tex') + '.pdf') : null)
  shownDir = out
  const errors = errorsIn(log, cwd)
  build.status = ok ? 'ok' : 'failed'
  build.errors = ok ? [] : errors.length ? errors : [{ file: root, line: 0, message: log.trim().split('\n').slice(-3).join(' ') }]
  build.warnings = logWarnings(path.join(out, path.basename(root, '.tex') + '.log'), cwd)
  build.hasPdf = fs.existsSync(pdfPath()!)
  build.chapter = chapter?.file ?? null
  build.canChapter = chapters.length > 0
  build.version++
  building = false
  changed(false)
  // the chapter build that had to wait for a whole one
  if (ok && wanted && !chapter && provenPreamble === preamble?.hash) again = true
  if (again) { again = false; runBuild() }
}

const field = (out: string, name: string) => out.match(new RegExp(`^${name}:(.*)$`, 'm'))?.[1]

/** Source position behind a point of the PDF (page from 1, x and y in points from the top left). */
export async function pdfToSource(page: number, x: number, y: number) {
  const { out } = await run('synctex', ['edit', '-o', `${page}:${x}:${y}:${pdfPath()}`], project.root)
  const input = field(out, 'Input')
  const line = Number(field(out, 'Line'))
  if (!input || !line) return null
  return { file: path.relative(project.root, path.resolve(input)), line }
}

/** PDF position of a source line. */
export async function sourceToPdf(file: string, line: number) {
  const root = texRoot()
  if (!root) return null
  const cwd = path.dirname(abs(root))
  // SyncTeX records inputs as TeX saw them: the root's folder, then ./relative
  for (const input of [`${cwd}/./${path.relative(cwd, abs(file))}`, abs(file)]) {
    const { out } = await run('synctex', ['view', '-i', `${line}:0:${input}`, '-o', pdfPath()!], cwd)
    const page = Number(field(out, 'Page'))
    if (page) return { page, x: Number(field(out, 'x')), y: Number(field(out, 'y')) }
  }
  return null
}
