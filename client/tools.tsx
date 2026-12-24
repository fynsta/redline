// Dialogs over the whole project: the check before handing in, search and replace, and the PDF that marks what changed.
import { useEffect, useRef, useState } from 'preact/hooks'
import { api, download } from './api.ts'
import type { Props } from './modals.tsx'
import type { Issue } from '../server/texcheck.ts'

export function Check({ open, close, act }: Props) {
  const [groups, setGroups] = useState<{ title: string; issues: Issue[] }[] | null>(null)
  const [checking, setChecking] = useState(false)
  const run = async () => {
    setChecking(true)
    const found = await act(() => api('POST', '/api/tex/check'))
    if (found) setGroups(found)
    setChecking(false)
  }
  useEffect(() => { run() }, [])
  return (
    <>
      <h2>Check before handing in</h2>
      {checking && <p role="status"><i class="rl-spin" /> Building the whole document and reading it…</p>}
      {!checking && groups?.length === 0 && <p>Nothing found: every reference, file and entry is there, and no to-do is left.</p>}
      <div class="rl-found">
        {groups?.map(({ title, issues }) => (
          <details open={issues.length <= 15}>
            <summary>{title} <b>{issues.length}</b></summary>
            <ul>
              {issues.map((issue) => (
                <li><button class="rl-goto" onClick={() => { open(issue.file, issue.line); close() }}>{issue.file}{issue.line ? `:${issue.line}` : ''}</button> {issue.message}</li>
              ))}
            </ul>
          </details>
        ))}
      </div>
      <div class="rl-row"><button onClick={run} disabled={checking}>Check again</button><span class="rl-grow" /><button class="rl-primary" onClick={close}>Close</button></div>
    </>
  )
}

const SEARCH_DELAY_MS = 250

export function Replace({ open, close, act, say }: Props) {
  const [query, setQuery] = useState({ find: '', replace: '', matchCase: false, word: false, regexp: false })
  const [found, setFound] = useState<{ matches: any[]; more: boolean } | null>(null)
  const [problem, setProblem] = useState('')
  /** Matches left out, by file and place. */
  const [skipped, setSkipped] = useState(new Set<string>())
  const asked = useRef(0)
  const id = (match: any) => `${match.file}:${match.from}`
  const find = async () => {
    const turn = ++asked.current
    try {
      const result = query.find ? await api('POST', '/api/search', query) : null
      if (turn !== asked.current) return
      setFound(result)
      setProblem('')
    } catch (error: any) {
      if (turn !== asked.current) return
      setFound(null)
      setProblem(error.message)
    }
    setSkipped(new Set())
  }
  useEffect(() => {
    // what is shown must be what a click replaces
    setFound(null)
    const timer = setTimeout(find, SEARCH_DELAY_MS)
    return () => { clearTimeout(timer); asked.current++ }
  }, [query])
  const files = [...new Set<string>(found?.matches.map((match) => match.file))]
  const picked = found?.matches.filter((match) => !skipped.has(id(match))) ?? []
  const skip = (matches: any[], on: boolean) => {
    const next = new Set(skipped)
    for (const match of matches) on ? next.add(id(match)) : next.delete(id(match))
    setSkipped(next)
  }
  const replace = () =>
    act(async () => {
      const { files } = await api('POST', '/api/replace', { query, places: picked.map(({ file, from, text }) => ({ file, from, text })) })
      close()
      say(`Replaced ${picked.length} in ${files} file${files === 1 ? '' : 's'}`, false, {
        label: 'Undo',
        run: () => act(async () => { await api('POST', '/api/replace/undo'); say('The replacement is undone') }),
      })
    })
  const toggle = (key: 'matchCase' | 'word' | 'regexp', label: string, title: string) => (
    <button aria-pressed={query[key]} aria-label={title} title={title} onClick={() => setQuery({ ...query, [key]: !query[key] })}>{label}</button>
  )
  return (
    <>
      <h2>Search and replace in every file</h2>
      <div class="rl-row rl-replace">
        <input autofocus placeholder="Find" aria-label="Find" value={query.find} onInput={(event) => setQuery({ ...query, find: event.currentTarget.value })} />
        {toggle('matchCase', 'Aa', 'Match case')}{toggle('word', 'W', 'Whole word')}{toggle('regexp', '.*', 'Regular expression')}
        <input placeholder="Replace with" aria-label="Replace with" value={query.replace} onInput={(event) => setQuery({ ...query, replace: event.currentTarget.value })} />
      </div>
      <p role="status">{problem || (found ? `${found.matches.length}${found.more ? '+' : ''} match${found.matches.length === 1 ? '' : 'es'} in ${files.length} file${files.length === 1 ? '' : 's'}` : '')}</p>
      {!!found?.matches.length && (
        <div class="rl-found">
          {files.map((file) => {
            const matches = found.matches.filter((match) => match.file === file)
            return (
              <details open>
                <summary><input type="checkbox" aria-label={`Replace in ${file}`} checked={matches.some((match) => !skipped.has(id(match)))} onChange={(event) => skip(matches, !event.currentTarget.checked)} /> {file} <b>{matches.length}</b></summary>
                <ul>
                  {matches.map((match) => (
                    <li>
                      <input type="checkbox" aria-label={`Replace in line ${match.line}`} checked={!skipped.has(id(match))} onChange={(event) => skip([match], !event.currentTarget.checked)} />{' '}
                      <button class="rl-goto" onClick={() => { open(file, match.line); close() }}>{match.line}</button>{' '}
                      <span class="rl-line">{match.before}{query.replace ? <><del>{match.text}</del><ins>{match.becomes}</ins></> : <mark>{match.text}</mark>}{match.after}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )
          })}
        </div>
      )}
      <div class="rl-row">
        <span class="rl-grow" /><button onClick={close}>Close</button>
        <button class="rl-primary" disabled={!picked.length} onClick={replace}>{query.replace ? `Replace ${picked.length}` : `Delete ${picked.length}`}</button>
      </div>
    </>
  )
}

export function Marked({ close, act, server }: Props) {
  const [commits, setCommits] = useState<any[] | null>(null)
  const [busy, setBusy] = useState('')
  useEffect(() => { api('GET', '/api/git/commits').then(setCommits, () => setCommits([])) }, [])
  const make = async (sha: string) => {
    setBusy(sha)
    const done = await act(async () => { await api('POST', '/api/tex/marked', { sha }); return true })
    setBusy('')
    if (!done) return
    download('/api/made?what=marked', `${server.project.name} since ${sha}.pdf`)
    close()
  }
  return (
    <>
      <h2>PDF of what changed since…</h2>
      <p>Pick the version to compare with. The PDF shows the document as it is now, additions and deletions marked.</p>
      {commits?.length === 0 && <p>There are no commits yet.</p>}
      <div class="rl-found">
        <ul>
          {commits?.map((c) => <li><button disabled={!!busy} class="rl-goto" onClick={() => make(c.sha)}>{busy === c.sha ? 'Building the PDF…' : c.subject}</button> <small>{c.date} · {c.author} · {c.sha}</small></li>)}
        </ul>
      </div>
      <div class="rl-row"><span class="rl-grow" /><button onClick={close}>Close</button></div>
    </>
  )
}
