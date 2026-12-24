// Git for the project's repository: status, history, Land (commit and push) and Pull with AI-merged conflicts.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import { runClaude } from './claude.ts'
import { parseConflicts, resolveConflicts, fitDiff } from './text.ts'
import { project, state, merge, withJob, changed, abs } from './store.ts'

const DIFF_CHARS_FOR_MESSAGE = 40000
const DIFF_CHARS_FOR_REVIEW = 40000
const LOG_COMMITS = 1000

// Diffs show a notebook as the text the editor shows, not as its JSON: git is told so for each command, and the project's own configuration stays as it is.
// The attributes file takes the place of the user's global one for these commands, so `detect` swaps in a copy that holds theirs too.
const OWN_ATTRIBUTES = path.join(import.meta.dirname, 'notebook.gitattributes')
let attributes = OWN_ATTRIBUTES
const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
const textconv = `diff.redline-notebook.textconv=${quoted(process.execPath)} ${quoted(path.join(import.meta.dirname, 'nbtext.ts'))}`

export function git(args: string[], cwd = project.gitRoot!, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('git', ['-c', `core.attributesFile=${attributes}`, '-c', textconv, ...args], { cwd, maxBuffer: 64 << 20, env: env && { ...process.env, ...env } }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr || stdout || error.message).trim())) : resolve(stdout),
    ),
  )
}
const tryGit = (args: string[], cwd?: string) => git(args, cwd).catch(() => '')

export async function detect(root: string) {
  project.gitRoot = (await tryGit(['rev-parse', '--show-toplevel'], root)).trim() || null
  if (!project.gitRoot) return
  let theirs = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'git', 'attributes')
  // not through git(), whose own setting would be the answer; git fails when none is set
  try { theirs = execFileSync('git', ['config', '--get', '--type=path', 'core.attributesFile'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || theirs } catch { /* the default place */ }
  if (fs.statSync(theirs, { throwIfNoEntry: false })?.isFile()) {
    // in the user's own folder, not a shared temporary one where another user could plant the file
    const both = path.join(os.homedir(), '.redline', 'gitattributes')
    fs.mkdirSync(path.dirname(both), { recursive: true })
    fs.writeFileSync(both, `${fs.readFileSync(theirs, 'utf8')}\n${fs.readFileSync(OWN_ATTRIBUTES, 'utf8')}`)
    attributes = both
  }
  project.superproject = (await tryGit(['rev-parse', '--show-superproject-working-tree'])).trim() || null
  // threads stay out of git unless the user removes this line
  const exclude = path.resolve(project.gitRoot, (await git(['rev-parse', '--git-path', 'info/exclude'])).trim())
  const lines = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : ''
  if (!lines.split('\n').includes('.redline/')) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true })
    fs.appendFileSync(exclude, `${lines && !lines.endsWith('\n') ? '\n' : ''}.redline/\n`)
  }
}

export async function status() {
  if (!project.gitRoot) return null
  const entries = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0').filter(Boolean)
  const files: { path: string; code: string }[] = []
  for (let i = 0; i < entries.length; i++) {
    const code = entries[i].slice(0, 2)
    files.push({ path: entries[i].slice(3), code: code.trim() })
    if (code[0] === 'R' || code[0] === 'C') i++
  }
  const [behind, ahead] = (await tryGit(['rev-list', '--left-right', '--count', '@{u}...HEAD'])).trim().split(/\s+/).map(Number)
  const merging = !!(await tryGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD']))
  return { files, ahead: ahead || 0, behind: behind || 0, merging, branch: (await tryGit(['branch', '--show-current'])).trim() }
}

/** Repository-relative path of a project-relative one. */
const inRepo = (file: string) => path.relative(project.gitRoot!, path.join(project.root, file))

/** The project folder's path inside the repository, '' when it is the repository itself. */
export const prefix = () => inRepo('')

// whitespace runs count as words, or git drops the space next to a changed word
const WORD_DIFF = ['--no-prefix', '--word-diff=porcelain', '--word-diff-regex=[^[:space:]]+|[[:space:]]+']

/** `command`'s diff as the porcelain word diff that `parseWordDiff` reads. */
const wordDiff = (command: string[], paths: string[] = [], env?: NodeJS.ProcessEnv) =>
  git(['-c', 'core.quotePath=false', ...command, ...WORD_DIFF, '--', ...paths], undefined, env)

/**
 * What the working tree changes against the last commit, as `run` diffs it. Files never added to git show as new:
 * they are marked "to be added" in a throwaway copy of the index, so the real index stays as it is.
 */
async function worktreeDiff(run: (command: string[], env: NodeJS.ProcessEnv) => Promise<string>) {
  const index = path.resolve(project.gitRoot!, (await git(['rev-parse', '--git-path', 'index'])).trim())
  const env = { GIT_INDEX_FILE: path.join(os.tmpdir(), `redline-index-${randomUUID()}`) }
  try {
    if (fs.existsSync(index)) {
      fs.copyFileSync(index, env.GIT_INDEX_FILE)
      // with the index's own time: git rereads a file changed in the second the index was written, and a newer copy would hide such an edit
      const { atime, mtime } = fs.statSync(index)
      fs.utimesSync(env.GIT_INDEX_FILE, atime, mtime)
    }
    // a file git cannot read is left out; the others are still shown
    await git(['add', '--intent-to-add', '--ignore-errors', '.'], undefined, env).catch(() => {})
    // there is no HEAD before the first commit
    return await run(['diff', 'HEAD'], env).catch(() => run(['diff'], env))
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true })
  }
}

/** The plain diff of `files`, for the AI that drafts the commit message. */
const diff = (files: string[]) => worktreeDiff((command, env) => git([...command, '--', ...files], undefined, env))

/** What the working tree changes in project file `file` against the last commit, for a review; '' when nothing. */
export async function fileChanges(file: string) {
  abs(file)
  return fitDiff(await diff([inRepo(file)]), DIFF_CHARS_FOR_REVIEW)
}

/** The word diff for the Changes dialog. With `from`, what the commits since that one changed: what a pull brought in. */
export const changes = (from?: string) => (from ? wordDiff(['diff', commitId(from), 'HEAD']) : worktreeDiff((command, env) => wordDiff(command, [], env)))

/** The commits that changed `file`, newest first and followed across renames; `path` is the file's repository path in that commit. */
export async function log(file: string) {
  // no paging: --skip counts commits before --follow has picked the file's own
  const out = await tryGit(['-c', 'core.quotePath=false', 'log', '--follow', '--diff-merges=first-parent', '--name-only', '-n', String(LOG_COMMITS), '--format=%x00%h%x09%ad%x09%an%x09%s', '--date=format:%Y-%m-%d %H:%M', '--', inRepo(file)])
  return out.split('\0').filter(Boolean).map((entry) => {
    const [line, name = inRepo(file)] = entry.split('\n').filter(Boolean)
    const [sha, date, author, subject] = line.split('\t')
    return { sha, date, author, subject, path: name }
  })
}

/** The latest commits that touched the project. */
export async function commits() {
  const out = await tryGit(['log', '-n', String(LOG_COMMITS), '--format=%h%x09%ad%x09%an%x09%s', '--date=format:%Y-%m-%d %H:%M', '--', project.root])
  return out.split('\n').filter(Boolean).map((line) => {
    const [sha, date, author, ...subject] = line.split('\t')
    return { sha, date, author, subject: subject.join('\t') }
  })
}

/** Writes the project as it was in commit `sha` into the folder `to`. */
export async function checkoutTo(sha: string, to: string) {
  const tar = `${to}.tar`
  fs.mkdirSync(to, { recursive: true })
  await git(['archive', '--format=tar', '-o', tar, commitId(sha)], project.root)
  await new Promise<void>((resolve, reject) => execFile('tar', ['-xf', tar, '-C', to], (error) => (error ? reject(error) : resolve())))
}

const commitId = (sha: string) => {
  if (!/^[0-9a-f]{4,40}$/.test(sha)) throw new Error('Not a commit id')
  return sha
}

/** The file at `repoPath`, its repository path in commit `sha` as `log` gives it. */
export const show = (sha: string, repoPath: string) => git(['show', '--textconv', `${commitId(sha)}:${repoPath}`])

/** What commit `sha` changed in the file at `repoPath` against its (first) parent, renames included, as a word diff. */
export const commitDiff = (sha: string, repoPath: string) =>
  wordDiff(['show', '--follow', '--format=', '--diff-merges=first-parent', commitId(sha)], [repoPath])

/** How project file `file` as it is now differs from its text in commit `sha` (at `repoPath` there), as a word diff from then to now. */
export const compare = (sha: string, repoPath: string, file: string) =>
  // a blob against a file on disk: git takes this form only without "--"
  git(['-c', 'core.quotePath=false', 'diff', ...WORD_DIFF, `${commitId(sha)}:${repoPath}`, abs(file)])

const claudeDefaults = () => ({
  cwd: project.root,
  model: state.settings.model,
  effort: state.settings.effort,
  tools: '',
})

/** A commit message for `files` (repository-relative), written by the AI from their diff. */
export async function draftMessage(files: string[]): Promise<string> {
  const changes = fitDiff(await diff(files), DIFF_CHARS_FOR_MESSAGE)
  const stat = await tryGit(['status', '--short', '--', ...files])
  const output = await withJob('Writing the commit message', (onActivity) =>
    runClaude({
      ...claudeDefaults(),
      sessionId: randomUUID(),
      resume: false,
      onActivity,
      system: 'You write git commit messages. Follow the commit rules in the project instructions if there are any. Otherwise: a subject in the imperative under 60 characters, a blank line, then what changed and why in paragraphs wrapped at 72 columns. No attribution lines.',
      schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
      prompt: `Write the commit message for these files:\n${stat}\n\nDiff against the last commit (long files are cut off where marked):\n${changes}`,
    }),
  ).catch((error) => {
    throw new Error(`The AI could not write the commit message: ${error.message}`)
  })
  return output.message
}

async function bumpParentPointer(subject: string): Promise<string> {
  const parent = project.superproject!
  const sub = path.relative(parent, project.gitRoot!)
  try {
    await git(['add', '--', sub], parent)
    if (!(await tryGit(['diff', '--cached', '--name-only', '--', sub], parent)).trim()) return ''
    await git(['commit', '-m', `Update the ${path.basename(sub)} pointer: ${subject}`, '--only', '--', sub], parent)
    await git(['push'], parent)
    return `Pointer updated and pushed in ${path.basename(parent)}.`
  } catch (error: any) {
    return `Landed, but the pointer in ${path.basename(parent)} was not updated: ${error.message}`
  }
}

/** `from`: the commit the branch stood at before a merge brought changes in. */
export type LandResult = { landed: boolean; note: string; question?: string; from?: string }

/** Commits `files` (repository-relative) with `message` and pushes; merges first when the remote moved. */
export async function land(files: string[], message: string, bump: boolean): Promise<LandResult> {
  if (files.length) {
    if (!message.trim()) throw new Error('The commit needs a message')
    await git(['add', '-A', '--', ...files])
    await git(['commit', '-m', message, '--', ...files])
  }
  let from: string | undefined
  try {
    await git(['push'])
  } catch (error: any) {
    if (!/rejected|fetch first|non-fast-forward/.test(error.message)) throw error
    const pulled = await pull()
    if (pulled.question) return { landed: false, note: 'Committed. The remote had moved and the merge needs your answer; press Land again afterwards to push.', question: pulled.question }
    from = pulled.from
    await git(['push'])
  }
  const subject = message.split('\n')[0] || (await git(['log', '-1', '--format=%s'])).trim()
  const pointer = bump && project.superproject ? await bumpParentPointer(subject) : project.superproject ? `The pointer in ${path.basename(project.superproject)} is now behind.` : ''
  return { landed: true, note: `Pushed. ${pointer}`.trim(), from }
}

/** `from`: the commit the branch stood at before the pull, when the pull brought changes in. */
export type PullResult = { note: string; question?: string; from?: string }

export async function pull(): Promise<PullResult> {
  await git(['fetch'])
  const before = (await tryGit(['rev-parse', 'HEAD'])).trim()
  try {
    const out = await git(['-c', 'merge.conflictStyle=diff3', 'merge', '--no-edit', '@{u}'])
    const moved = (await tryGit(['rev-parse', 'HEAD'])).trim() !== before
    return { note: out.trim().split('\n').pop() || 'Up to date.', from: moved && before ? before : undefined }
  } catch (error) {
    if (!(await conflicted()).length) throw error
  }
  merge.sessionId = randomUUID()
  return resolveMerge()
}

const conflicted = async () => (await git(['diff', '--name-only', '--diff-filter=U'])).split('\n').filter(Boolean)

/** Asks the AI to resolve every conflict; applies and commits, or returns its question. */
export async function resolveMerge(answer?: string): Promise<PullResult> {
  const files = await conflicted()
  const read = (file: string) => fs.readFileSync(path.join(project.gitRoot!, file), 'utf8')
  const blocks = files.flatMap((file) => {
    const conflicts = parseConflicts(read(file))
    if (!conflicts.length) throw new Error(`${file} cannot be merged as text. Abort the merge or resolve it outside Redline.`)
    return conflicts.map((conflict, n) => ({ id: `${file}#${n}`, file, ...conflict }))
  })
  const listing = blocks
    .map((b) => `<conflict id="${b.id}">\n<ours>\n${b.ours}</ours>\n${b.base === null ? '' : `<base>\n${b.base}</base>\n`}<theirs>\n${b.theirs}</theirs>\n</conflict>`)
    .join('\n\n')
  const first = answer === undefined
  const output = await withJob('Merging the pulled changes', (onActivity) =>
    runClaude({
      ...claudeDefaults(),
      sessionId: merge.sessionId!,
      resume: !first,
      onActivity,
      system: 'You merge git conflicts in a writing project. "ours" is the local text, "theirs" the pulled text, "base" what both started from. Keep every change both sides made; when both changed the same words and the intent is clear, combine them. When both sides reworded the same sentence in different ways and only one wording can stay, do not pick one yourself: put one question in "question" and leave "resolutions" empty. Otherwise "question" is empty and "resolutions" has the final text for every conflict id, without conflict markers. "summary" says in one or two sentences what you kept.',
      schema: {
        type: 'object',
        properties: {
          question: { type: 'string' },
          summary: { type: 'string' },
          resolutions: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'] } },
        },
        required: ['question', 'summary', 'resolutions'],
      },
      prompt: first ? `Resolve these conflicts:\n\n${listing}` : `The user answers: ${answer}\n\nNow resolve every conflict.`,
    }),
  )
  if (output.question) {
    merge.question = output.question
    changed(false)
    return { note: 'The merge needs your answer.', question: output.question }
  }
  const text = new Map<string, string>(output.resolutions.map((r: any) => [r.id, r.text]))
  const missing = blocks.filter((b) => !text.has(b.id))
  if (missing.length) throw new Error(`The AI left ${missing.length} conflicts unresolved. Pull again to retry, or abort the merge.`)
  for (const file of files) {
    const resolutions = blocks.filter((b) => b.file === file).map((b) => text.get(b.id)!)
    fs.writeFileSync(path.join(project.gitRoot!, file), resolveConflicts(read(file), resolutions))
  }
  await git(['add', '--', ...files])
  const before = (await git(['rev-parse', 'HEAD'])).trim()
  await git(['commit', '--no-edit'])
  merge.question = merge.sessionId = null
  changed(false)
  return { note: `Merged ${blocks.length} conflict${blocks.length > 1 ? 's' : ''} in ${files.join(', ')}. ${output.summary}`, from: before }
}

export async function abortMerge() {
  await git(['merge', '--abort'])
  merge.question = merge.sessionId = null
  changed(false)
}
