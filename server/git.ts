// Git for the project's repository: status, history, Land (commit and push) and Pull with AI-merged conflicts.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { runClaude } from './claude.ts'
import { parseConflicts, resolveConflicts, fitDiff } from './text.ts'
import { project, state, merge, withJob, changed } from './store.ts'

const DIFF_CHARS_FOR_MESSAGE = 40000

export function git(args: string[], cwd = project.gitRoot!, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('git', args, { cwd, maxBuffer: 64 << 20, env: env && { ...process.env, ...env } }, (error, stdout, stderr) =>
      error ? reject(new Error((stderr || stdout || error.message).trim())) : resolve(stdout),
    ),
  )
}
const tryGit = (args: string[], cwd?: string) => git(args, cwd).catch(() => '')

export async function detect(root: string) {
  project.gitRoot = (await tryGit(['rev-parse', '--show-toplevel'], root)).trim() || null
  if (!project.gitRoot) return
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

/** `command`'s diff as the porcelain word diff that `parseWordDiff` reads. */
const wordDiff = (command: string[], paths: string[] = [], env?: NodeJS.ProcessEnv) =>
  // whitespace runs count as words, or git drops the space next to a changed word
  git(['-c', 'core.quotePath=false', ...command, '--no-prefix', '--word-diff=porcelain', '--word-diff-regex=[^[:space:]]+|[[:space:]]+', '--', ...paths], undefined, env)

/**
 * What the working tree changes against the last commit, as `run` diffs it. Files never added to git show as new:
 * they are marked "to be added" in a throwaway copy of the index, so the real index stays as it is.
 */
async function worktreeDiff(run: (command: string[], env: NodeJS.ProcessEnv) => Promise<string>) {
  const index = path.resolve(project.gitRoot!, (await git(['rev-parse', '--git-path', 'index'])).trim())
  const env = { GIT_INDEX_FILE: path.join(os.tmpdir(), `redline-index-${randomUUID()}`) }
  try {
    if (fs.existsSync(index)) fs.copyFileSync(index, env.GIT_INDEX_FILE)
    // a file git cannot read is left out; the others are still shown
    await git(['add', '--intent-to-add', '--ignore-errors', '.'], undefined, env).catch(() => {})
    // there is no HEAD before the first commit
    return await run(['diff', 'HEAD'], env).catch(() => run(['diff'], env))
  } finally {
    fs.rmSync(env.GIT_INDEX_FILE, { force: true })
  }
}

/** The plain diff, for the AI that drafts the commit message. */
const diff = () => worktreeDiff((command, env) => git([...command, '--'], undefined, env))

/** The word diff, for the Changes dialog. */
export const changes = () => worktreeDiff((command, env) => wordDiff(command, [], env))

/** The last 40 commits that changed `file`, followed across renames; `path` is the file's repository path in that commit. */
export async function log(file: string) {
  const out = await tryGit(['-c', 'core.quotePath=false', 'log', '--follow', '--diff-merges=first-parent', '--name-only', '-n', '40', '--format=%x00%h%x09%ad%x09%an%x09%s', '--date=format:%Y-%m-%d %H:%M', '--', inRepo(file)])
  return out.split('\0').filter(Boolean).map((entry) => {
    const [line, name = inRepo(file)] = entry.split('\n').filter(Boolean)
    const [sha, date, author, subject] = line.split('\t')
    return { sha, date, author, subject, path: name }
  })
}

const commitId = (sha: string) => {
  if (!/^[0-9a-f]{4,40}$/.test(sha)) throw new Error('Not a commit id')
  return sha
}

/** The file at `repoPath`, its repository path in commit `sha` as `log` gives it. */
export const show = (sha: string, repoPath: string) => git(['show', `${commitId(sha)}:${repoPath}`])

/** What commit `sha` changed in the file at `repoPath` against its (first) parent, renames included, as a word diff. */
export const commitDiff = (sha: string, repoPath: string) =>
  wordDiff(['show', '--follow', '--format=', '--diff-merges=first-parent', commitId(sha)], [repoPath])

const claudeDefaults = () => ({
  cwd: project.root,
  model: state.settings.model,
  effort: state.settings.effort,
  tools: '',
})

export async function draftMessage(files: string[]): Promise<string> {
  const changes = fitDiff(await diff(), DIFF_CHARS_FOR_MESSAGE)
  const stat = await tryGit(['status', '--short', '--', ...files])
  try {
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
    )
    return output.message
  } catch {
    return ''
  }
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

export type LandResult = { landed: boolean; note: string; question?: string }

/** Commits `files` (repository-relative) with `message` and pushes; merges first when the remote moved. */
export async function land(files: string[], message: string, bump: boolean): Promise<LandResult> {
  if (files.length) {
    if (!message.trim()) throw new Error('The commit needs a message')
    await git(['add', '-A', '--', ...files])
    await git(['commit', '-m', message, '--', ...files])
  }
  try {
    await git(['push'])
  } catch (error: any) {
    if (!/rejected|fetch first|non-fast-forward/.test(error.message)) throw error
    const pulled = await pull()
    if (pulled.question) return { landed: false, note: 'Committed. The remote had moved and the merge needs your answer; press Land again afterwards to push.', question: pulled.question }
    await git(['push'])
  }
  const subject = message.split('\n')[0] || (await git(['log', '-1', '--format=%s'])).trim()
  const pointer = bump && project.superproject ? await bumpParentPointer(subject) : project.superproject ? `The pointer in ${path.basename(project.superproject)} is now behind.` : ''
  return { landed: true, note: `Pushed. ${pointer}`.trim() }
}

export type PullResult = { note: string; question?: string }

export async function pull(): Promise<PullResult> {
  await git(['fetch'])
  try {
    const out = await git(['-c', 'merge.conflictStyle=diff3', 'merge', '--no-edit', '@{u}'])
    return { note: out.trim().split('\n').pop() || 'Up to date.' }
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
  await git(['commit', '--no-edit'])
  merge.question = merge.sessionId = null
  changed(false)
  return { note: `Merged ${blocks.length} conflict${blocks.length > 1 ? 's' : ''} in ${files.join(', ')}. ${output.summary}` }
}

export async function abortMerge() {
  await git(['merge', '--abort'])
  merge.question = merge.sessionId = null
  changed(false)
}
