import { useEffect, useState } from 'preact/hooks'
import { api, type Act } from './api.ts'
import { parseWordDiff, reverseDiff, statusWord, type DiffPart } from '../server/text.ts'
import { Check, Marked, Replace } from './tools.tsx'

const HISTORY_PAGE = 40

/** Shows a message for a while, with a button for what can be done about it. */
export type Say = (text: string, error?: boolean, action?: { label: string; run: () => void }) => void

export type ModalState =
  | null
  | { kind: 'review'; file: string }
  | { kind: 'land'; status: any }
  | { kind: 'merge'; question: string }
  | { kind: 'errors' }
  | { kind: 'history'; file: string }
  /** `from`: show what the commits since that one changed, after a pull, instead of the uncommitted changes */
  | { kind: 'diff'; from?: string }
  | { kind: 'settings' }
  | { kind: 'check' }
  | { kind: 'replace' }
  /** the PDF that marks what changed since a commit */
  | { kind: 'marked' }

export type Props = {
  state: ModalState
  server: any
  close: () => void
  /** Opens another dialog in place of this one. */
  show: (state: ModalState) => void
  /** The project's files that the editor can open. */
  files: string[]
  /** The CSS color-scheme in use: 'light dark' follows the system. */
  scheme: string
  setScheme: (scheme: string) => void
  act: Act
  say: Say
  refreshGit: () => void
  open: (path: string, line?: number) => void
  /** Opens the file at the line and starts a thread there asking the AI for `text`. */
  ask: (path: string, line: number, text: string) => void
}

function Review({ state, close, act }: Props & { state: { kind: 'review'; file: string } }) {
  const [instruction, setInstruction] = useState('')
  const start = () => act(() => api('POST', '/api/review', { file: state.file, instruction })).then(close)
  return (
    <>
      <h2>Review recent changes in {state.file}</h2>
      <p>The AI reads what changed in this file since the last commit and leaves each point as its own thread, with a proposed change where it has one.</p>
      <textarea autofocus placeholder="What to look for (optional), e.g. check against the writing guide, tighten, find unclear claims" value={instruction} onInput={(event) => setInstruction(event.currentTarget.value)} />
      <div class="rl-row"><span class="rl-grow" /><button onClick={close}>Cancel</button><button class="rl-primary" onClick={start}>Start review</button></div>
    </>
  )
}

function Land({ state, server, close, show, act, say, refreshGit }: Props & { state: { kind: 'land'; status: any } }) {
  const all: string[] = state.status.files.map((f: any) => f.path)
  const [picked, setPicked] = useState(new Set(all))
  const [message, setMessage] = useState('')
  const [drafting, setDrafting] = useState(all.length > 0)
  const [bump, setBump] = useState<boolean>(server.settings.bumpParentPointer)
  const [landing, setLanding] = useState(false)

  /** Has the AI write the message for the ticked files; `replace` also when one is there already. */
  const draft = async (replace: boolean) => {
    setDrafting(true)
    const drafted = await act(() => api('POST', '/api/git/draft', { files: [...picked] }))
    setDrafting(false)
    if (drafted) setMessage((typed) => (replace ? drafted.message : typed || drafted.message))
  }
  useEffect(() => { if (all.length) draft(false) }, [])

  const toggle = (path: string) => {
    const next = new Set(picked)
    next.has(path) ? next.delete(path) : next.add(path)
    setPicked(next)
  }
  const land = async () => {
    setLanding(true)
    const result = await act(() => api('POST', '/api/git/land', { files: [...picked], message, bump }))
    setLanding(false)
    refreshGit()
    if (!result) return
    say(result.note)
    // the remote had moved: show what the merge brought in
    result.from ? show({ kind: 'diff', from: result.from }) : close()
  }
  const nothingToDo = picked.size === 0 && !state.status.ahead

  return (
    <>
      <h2>Land on {state.status.branch || 'the current branch'}</h2>
      {all.length > 0 ? (
        <>
          <div class="rl-files">
            {state.status.files.map((f: any) => (
              <label><input type="checkbox" checked={picked.has(f.path)} onChange={() => toggle(f.path)} /> {f.path} <small>{statusWord(f.code)}</small></label>
            ))}
          </div>
          <textarea class="rl-message" rows={8} placeholder={drafting ? 'The AI is writing the commit message…' : 'Commit message'} value={message} onInput={(event) => setMessage(event.currentTarget.value)} />
        </>
      ) : (
        <p>No changed files. {state.status.ahead} commit{state.status.ahead === 1 ? '' : 's'} will be pushed.</p>
      )}
      {server.project.superproject && (
        <label><input type="checkbox" checked={bump} onChange={(event) => setBump(event.currentTarget.checked)} /> Also commit and push the new pointer in {server.project.superproject}</label>
      )}
      <div class="rl-row">
        {all.length > 0 && <button onClick={() => draft(true)} disabled={drafting || !picked.size} title="Have the AI write the message for the ticked files">{drafting ? 'Drafting…' : 'Draft again'}</button>}
        <span class="rl-grow" /><button onClick={close}>Cancel</button>
        <button class="rl-primary" onClick={land} disabled={landing || nothingToDo || (picked.size > 0 && !message.trim())}>
          {landing ? 'Landing…' : picked.size ? 'Commit and push' : 'Push'}
        </button>
      </div>
    </>
  )
}

function Merge({ state, show, act, say, refreshGit }: Props & { state: { kind: 'merge'; question: string } }) {
  const [answer, setAnswer] = useState('')
  const [sending, setSending] = useState(false)
  const send = async () => {
    setSending(true)
    const result = await act(() => api('POST', '/api/git/answer', { answer }))
    setSending(false)
    refreshGit()
    if (!result) return
    say(result.note)
    // shown once the question is gone
    if (result.from) show({ kind: 'diff', from: result.from })
  }
  return (
    <>
      <h2>The merge needs your answer</h2>
      <p class="rl-question">{state.question}</p>
      <textarea autofocus value={answer} onInput={(event) => setAnswer(event.currentTarget.value)} />
      <div class="rl-row">
        <button class="rl-danger" onClick={() => act(() => api('POST', '/api/git/abort')).then(refreshGit)}>Abort merge</button>
        <span class="rl-grow" />
        <button class="rl-primary" onClick={send} disabled={sending || !answer.trim()}>{sending ? 'Merging…' : 'Answer and merge'}</button>
      </div>
    </>
  )
}

/**
 * A parsed word diff: deletions red, additions green, file names and line numbers as headings.
 * `jump` gives what a click on a heading does, or nothing when its place cannot be opened; its `file` is the diff's last file heading.
 */
function WordDiff({ parts, jump }: { parts: DiffPart[]; jump: (file: string | undefined, line?: number) => (() => void) | undefined }) {
  let file: string | undefined
  return (
    <pre class="rl-difftext">
      {parts.map((p) => {
        if (p.kind === 'add') return <ins>{p.text}</ins>
        if (p.kind === 'del') return <del>{p.text}</del>
        if (p.kind === 'same') return p.text
        if (p.kind === 'file') file = p.text
        // "Renamed from" is a heading with no place of its own
        const go = (p.kind === 'file' || p.line) && jump(file, p.line)
        return <span class={p.kind}>{go ? <button class="rl-link" title="Open in the editor" onClick={go}>{p.text}</button> : p.text}{'\n'}</span>
      })}
    </pre>
  )
}

function History({ state, close, act, say, open }: Props & { state: { kind: 'history'; file: string } }) {
  const [commits, setCommits] = useState<any[] | null>(null)
  const [count, setCount] = useState(HISTORY_PAGE)
  // `restoring`: the parts are what restoring that version would change in the text as it is now, not what the commit changed
  const [shown, setShown] = useState<{ commit: any; parts: DiffPart[]; restoring: boolean } | null>(null)
  useEffect(() => { api('GET', `/api/git/log?path=${encodeURIComponent(state.file)}`).then(setCommits, () => setCommits([])) }, [])
  // commit.path is the file's name in that commit, which differs before a rename
  const at = (commit: any) => `sha=${commit.sha}&path=${encodeURIComponent(commit.path)}`
  const show = (commit: any, restoring = false) => act(async () => {
    const { text } = await api('GET', restoring ? `/api/git/compare?${at(commit)}&file=${encodeURIComponent(state.file)}` : `/api/git/commitdiff?${at(commit)}`)
    // the title already names the file
    const parts = parseWordDiff(text).filter((p) => p.kind !== 'file')
    // git compares that version with the text now; restoring goes the other way
    setShown({ commit, restoring, parts: restoring ? reverseDiff(parts) : parts })
  })
  const restore = () => act(async () => {
    const { text } = await api('GET', `/api/git/show?${at(shown!.commit)}`)
    await api('PUT', '/api/file', { path: state.file, text })
    say(`Restored ${state.file} from ${shown!.commit.sha}. Nothing is committed.`)
    close()
  })
  return (
    <>
      <h2>History of {state.file}</h2>
      {commits?.length === 0 && <p>No commits touch this file.</p>}
      <div class="rl-history">
        <ul>
          {commits?.slice(0, count).map((c) => <li class={shown?.commit === c ? 'on' : ''} onClick={() => show(c)}><b>{c.subject}</b><span>{c.date} · {c.author} · {c.sha}</span></li>)}
          {commits && commits.length > count && <li onClick={() => setCount(count + HISTORY_PAGE)}>Show older</li>}
        </ul>
        {shown && (
          <div>
            <p class="rl-hint">{shown.restoring ? 'Restoring this version would change the text as it is now: red goes, green comes back.' : 'What this commit changed.'}</p>
            {shown.parts.length
              // a line of an old commit is only near its place in the text now
              ? <WordDiff parts={shown.parts} jump={(_, line) => () => { open(state.file, line); close() }} />
              : <p>{shown.restoring ? 'The text already reads as in this version.' : 'This commit did not change the text of this file.'}</p>}
          </div>
        )}
      </div>
      <div class="rl-row">
        {shown && <button onClick={() => show(shown.commit, !shown.restoring)}>{shown.restoring ? 'Show what the commit changed' : 'Preview restore'}</button>}
        <span class="rl-grow" /><button onClick={close}>Close</button>
        {shown && <button class="rl-primary" onClick={restore}>Restore this version</button>}
      </div>
    </>
  )
}

function Diff({ state, files, open, close }: Props & { state: { kind: 'diff'; from?: string } }) {
  const [parts, setParts] = useState<DiffPart[] | null>(null)
  // the project folder's path in the repository, which the diff's paths start with
  const [prefix, setPrefix] = useState('')
  useEffect(() => {
    api('GET', `/api/git/diff${state.from ? `?from=${state.from}` : ''}`).then((d) => { setPrefix(d.prefix && `${d.prefix}/`); setParts(parseWordDiff(d.text)) }, () => setParts([]))
  }, [state.from])
  const jump = (path = '', line?: number) => {
    const file = path.startsWith(prefix) ? path.slice(prefix.length) : ''
    return files.includes(file) ? () => { open(file, line); close() } : undefined
  }
  return (
    <>
      <h2>{state.from ? 'What the pull brought in' : 'Changes since the last commit'}</h2>
      {parts?.length === 0 && <p>No changes.</p>}
      {!!parts?.length && <WordDiff parts={parts} jump={jump} />}
      <div class="rl-row"><span class="rl-grow" /><button onClick={close}>Close</button></div>
    </>
  )
}

function Settings({ server, close, act, scheme, setScheme }: Props) {
  const [root, setRoot] = useState(server.settings.texRoot)
  const set = (settings: object) => act(() => api('PUT', '/api/settings', settings))
  const select = (key: string, options: [string, string][]) => (
    <select value={server.settings[key]} onChange={(event) => set({ [key]: event.currentTarget.value })}>
      {options.map(([value, label]) => <option value={value}>{label}</option>)}
    </select>
  )
  const same = (values: string[]): [string, string][] => values.map((v) => [v, v])
  return (
    <>
      <h2>Settings</h2>
      <div class="rl-settings">
        <label for="rl-mode">AI edits<small>What happens to a change the AI makes</small></label>
        <span id="rl-mode">{select('mode', [['suggest', 'Suggested: I accept or reject each one'], ['direct', 'Applied at once, each with a revert']])}</span>
        <label>Model</label>{select('model', same(['fable', 'opus', 'sonnet', 'haiku']))}
        <label>Effort<small>Higher is slower and more thorough</small></label>{select('effort', same(['low', 'medium', 'high', 'xhigh', 'max']))}
        <label for="rl-scheme">Theme<small>Kept in this browser</small></label>
        <select id="rl-scheme" value={scheme} onChange={(event) => setScheme(event.currentTarget.value)}>
          <option value="light dark">Match the system</option>
          <option value="light">Light</option>
          <option value="dark">Dark</option>
        </select>
        <label>Root .tex file</label>
        <input value={root} placeholder="detected from \documentclass" onInput={(event) => setRoot(event.currentTarget.value)} onBlur={() => root !== server.settings.texRoot && set({ texRoot: root })} />
        <label class="rl-full"><input type="checkbox" checked={server.settings.precompilePreamble} onChange={(event) => set({ precompilePreamble: event.currentTarget.checked })} /> Faster PDF builds: compile the LaTeX preamble once and reuse it<small>Turn off if the preview ever differs from a normal build</small></label>
        <label class="rl-full"><input type="checkbox" checked={server.settings.bumpParentPointer} onChange={(event) => set({ bumpParentPointer: event.currentTarget.checked })} /> When the project is a submodule, Land also updates its pointer in the parent repository</label>
      </div>
      <div class="rl-row"><span class="rl-grow" /><button class="rl-primary" onClick={close}>Done</button></div>
    </>
  )
}

function Errors({ server, close, open, ask, act, say }: Props) {
  const errors: any[] = server.build.errors
  const where = (e: any) => `${e.file}${e.line ? `:${e.line}` : ''}`
  const all = errors.map((e) => `${where(e)}: ${e.message}`).join('\n')
  const copy = () => act(() => navigator.clipboard.writeText(all)).then(() => say('Copied the errors'))
  const fix = () => { ask(errors[0].file, errors[0].line, `The PDF does not build. Find the cause and fix it:\n${all}`); close() }
  return (
    <>
      <h2>The PDF did not build</h2>
      <p class="rl-hint">{errors.length === 1 ? 'LaTeX stopped at this error.' : `LaTeX reported ${errors.length} errors; the first is usually the cause.`}{errors[0].line ? ' The line is where LaTeX noticed it; the mistake can sit a little earlier.' : ''}</p>
      <ul class="rl-errors">
        {errors.map((e) => (
          <li>
            <button class="rl-link" title="Open in the editor" onClick={() => { open(e.file, e.line); close() }}>{where(e)}</button>
            <code>{e.message}</code>
          </li>
        ))}
      </ul>
      <div class="rl-row">
        <button onClick={copy}>Copy errors</button>
        <button onClick={() => act(() => api('POST', '/api/build')).then(close)}>Build again</button>
        <span class="rl-grow" /><button onClick={close}>Close</button>
        <button class="rl-primary" autofocus onClick={fix} title="Start a thread at the first error, asking the AI to fix it">Ask AI to fix</button>
      </div>
    </>
  )
}

export function Modal(props: Props) {
  const { state } = props
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && state?.kind !== 'merge' && props.close()
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [state?.kind])
  if (!state) return null
  const wide = ['history', 'diff', 'check', 'replace'].includes(state.kind)
  return (
    <div class="rl-backdrop" onClick={(event) => event.target === event.currentTarget && state.kind !== 'merge' && props.close()}>
      <div class={`rl-modal ${wide ? 'rl-wide' : ''}`}>
        {state.kind === 'review' && <Review {...props} state={state} />}
        {state.kind === 'land' && <Land {...props} state={state} />}
        {state.kind === 'merge' && <Merge {...props} state={state} />}
        {state.kind === 'history' && <History {...props} state={state} />}
        {state.kind === 'diff' && <Diff {...props} state={state} />}
        {state.kind === 'settings' && <Settings {...props} />}
        {state.kind === 'errors' && <Errors {...props} />}
        {state.kind === 'check' && <Check {...props} />}
        {state.kind === 'replace' && <Replace {...props} />}
        {state.kind === 'marked' && <Marked {...props} />}
      </div>
    </div>
  )
}
