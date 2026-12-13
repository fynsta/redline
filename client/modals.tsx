import { useEffect, useState } from 'preact/hooks'
import { api, type Act } from './api.ts'
import { parseWordDiff, type DiffPart } from '../server/text.ts'

export type ModalState =
  | null
  | { kind: 'review'; file: string; quote: string | null; pos: number }
  | { kind: 'land'; status: any }
  | { kind: 'merge'; question: string }
  | { kind: 'errors' }
  | { kind: 'history'; file: string }
  | { kind: 'diff' }
  | { kind: 'settings' }

type Props = {
  state: ModalState
  server: any
  close: () => void
  /** The CSS color-scheme in use: 'light dark' follows the system. */
  scheme: string
  setScheme: (scheme: string) => void
  act: Act
  say: (text: string, error?: boolean) => void
  refreshGit: () => void
  open: (path: string, line?: number) => void
}

function Review({ state, close, act }: Props & { state: { kind: 'review'; file: string; quote: string | null; pos: number } }) {
  const [instruction, setInstruction] = useState('')
  const start = () => act(() => api('POST', '/api/review', { file: state.file, quote: state.quote, pos: state.pos, instruction })).then(close)
  return (
    <>
      <h2>Review {state.quote ? 'the selection' : state.file}</h2>
      <p>The AI reads the text and leaves each point as its own thread, with a proposed change where it has one.</p>
      <textarea autofocus placeholder="What to look for (optional), e.g. check against the writing guide, tighten, find unclear claims" value={instruction} onInput={(event) => setInstruction(event.currentTarget.value)} />
      <div class="rl-row"><span class="rl-grow" /><button onClick={close}>Cancel</button><button class="rl-primary" onClick={start}>Start review</button></div>
    </>
  )
}

function Land({ state, server, close, act, say, refreshGit }: Props & { state: { kind: 'land'; status: any } }) {
  const all: string[] = state.status.files.map((f: any) => f.path)
  const [picked, setPicked] = useState(new Set(all))
  const [message, setMessage] = useState('')
  const [drafting, setDrafting] = useState(all.length > 0)
  const [bump, setBump] = useState<boolean>(server.settings.bumpParentPointer)
  const [landing, setLanding] = useState(false)

  useEffect(() => {
    if (!all.length) return
    api('POST', '/api/git/draft', { files: all }).then(({ message: drafted }) => {
      setMessage((typed) => typed || drafted)
      setDrafting(false)
    }, () => setDrafting(false))
  }, [])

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
    if (result) { say(result.note); close() }
  }
  const nothingToDo = picked.size === 0 && !state.status.ahead

  return (
    <>
      <h2>Land on {state.status.branch || 'the current branch'}</h2>
      {all.length > 0 ? (
        <>
          <div class="rl-files">
            {state.status.files.map((f: any) => (
              <label><input type="checkbox" checked={picked.has(f.path)} onChange={() => toggle(f.path)} /> <code>{f.code}</code> {f.path}</label>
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
        <span class="rl-grow" /><button onClick={close}>Cancel</button>
        <button class="rl-primary" onClick={land} disabled={landing || nothingToDo || (picked.size > 0 && !message.trim())}>
          {landing ? 'Landing…' : picked.size ? 'Commit and push' : 'Push'}
        </button>
      </div>
    </>
  )
}

function Merge({ state, act, say, refreshGit }: Props & { state: { kind: 'merge'; question: string } }) {
  const [answer, setAnswer] = useState('')
  const [sending, setSending] = useState(false)
  const send = async () => {
    setSending(true)
    const result = await act(() => api('POST', '/api/git/answer', { answer }))
    setSending(false)
    refreshGit()
    if (result) say(result.note)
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

/** A parsed word diff: deletions red, additions green, file names and line numbers as headings. */
function WordDiff({ parts }: { parts: DiffPart[] }) {
  return (
    <pre class="rl-difftext">
      {parts.map((p) => p.kind === 'add' ? <ins>{p.text}</ins> : p.kind === 'del' ? <del>{p.text}</del> : p.kind === 'same' ? p.text : <span class={p.kind}>{p.text + '\n'}</span>)}
    </pre>
  )
}

function History({ state, close, act, say }: Props & { state: { kind: 'history'; file: string } }) {
  const [commits, setCommits] = useState<any[] | null>(null)
  const [shown, setShown] = useState<{ commit: any; parts: DiffPart[] } | null>(null)
  useEffect(() => { api('GET', `/api/git/log?path=${encodeURIComponent(state.file)}`).then(setCommits, () => setCommits([])) }, [])
  // commit.path is the file's name in that commit, which differs before a rename
  const at = (commit: any) => `sha=${commit.sha}&path=${encodeURIComponent(commit.path)}`
  const show = (commit: any) => act(async () => {
    const { text } = await api('GET', `/api/git/commitdiff?${at(commit)}`)
    // the title already names the file
    setShown({ commit, parts: parseWordDiff(text).filter((p) => p.kind !== 'file') })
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
        <ul>{commits?.map((c) => <li class={shown?.commit === c ? 'on' : ''} onClick={() => show(c)}><b>{c.subject}</b><span>{c.date} · {c.author} · {c.sha}</span></li>)}</ul>
        {shown && (shown.parts.length ? <WordDiff parts={shown.parts} /> : <p>This commit did not change the text of this file.</p>)}
      </div>
      <div class="rl-row"><span class="rl-grow" /><button onClick={close}>Close</button>{shown && <button class="rl-primary" onClick={restore}>Restore this version</button>}</div>
    </>
  )
}

function Diff({ close }: Props) {
  const [parts, setParts] = useState<DiffPart[] | null>(null)
  useEffect(() => { api('GET', '/api/git/diff').then((d) => setParts(parseWordDiff(d.text)), () => setParts([])) }, [])
  return (
    <>
      <h2>Changes since the last commit</h2>
      {parts?.length === 0 && <p>No changes.</p>}
      {!!parts?.length && <WordDiff parts={parts} />}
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

function Errors({ server, close, open }: Props) {
  return (
    <>
      <h2>The PDF did not build</h2>
      <ul class="rl-errors">{server.build.errors.map((e: any) => <li onClick={() => { open(e.file, e.line); close() }}><b>{e.file}{e.line ? `:${e.line}` : ''}</b> {e.message}</li>)}</ul>
      <div class="rl-row"><span class="rl-grow" /><button onClick={close}>Close</button></div>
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
  const wide = state.kind === 'history' || state.kind === 'diff'
  return (
    <div class="rl-backdrop" onClick={(event) => event.target === event.currentTarget && state.kind !== 'merge' && props.close()}>
      <div class={`rl-modal ${wide ? 'rl-wide' : ''}`}>
        {state.kind === 'review' && <Review {...props} state={state} />}
        {state.kind === 'land' && <Land {...props} state={state} />}
        {state.kind === 'merge' && <Merge {...props} state={state} />}
        {state.kind === 'history' && <History {...props} state={state} />}
        {state.kind === 'diff' && <Diff {...props} />}
        {state.kind === 'settings' && <Settings {...props} />}
        {state.kind === 'errors' && <Errors {...props} />}
      </div>
    </div>
  )
}
