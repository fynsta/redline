import { useEffect, useRef, useState } from 'preact/hooks'
import { api, onEnter, type Act } from './api.ts'
import { diffWords } from '../server/text.ts'
import { Icon } from './icons.tsx'

/** A proposed edit, word by word. Unchanged text is cut down to the 60 characters next to each change. */
function Diff({ old, text }: { old: string; text: string }) {
  const changes = diffWords(old, text)
  const context = (s: string, i: number) => {
    const afterChange = i > 0 ? s.slice(0, 60) : ''
    const beforeChange = i < changes.length - 1 ? s.slice(-60) : ''
    return changes.length > 1 && s.length > afterChange.length + beforeChange.length + 10 ? `${afterChange}…${beforeChange}` : s
  }
  return (
    <div class="rl-diff">
      {changes.map((change, i) => change.kind === 'del' ? <del>{change.text}</del> : change.kind === 'add' ? <ins>{change.text}</ins> : context(change.text, i))}
    </div>
  )
}

function EditRow({ thread, edit, change, act }: { thread: any; edit: any; change: (edit: any) => void; act: Act }) {
  const send = (action: string) => act(() => api('POST', '/api/edit', { thread: thread.id, edit: edit.id, action }))
  return (
    <div class={`rl-edit rl-edit-${edit.status}`}>
      {edit.file !== thread.file && <div class="rl-file">{edit.file}</div>}
      <Diff old={edit.old} text={edit.new} />
      <div class="rl-row">
        {edit.status === 'proposed' && edit.stale && <span class="rl-stale" title="The text this edit replaces has changed. Ask the AI to redo it.">Out of date</span>}
        {edit.status === 'proposed' && !edit.stale && <button class="rl-iconbtn rl-primary" aria-label="Accept" title="Accept" onClick={() => send('accept')}><Icon name="accept" /></button>}
        {edit.status === 'proposed' && !edit.stale && (
          // not a click on the card: that would move the cursor to the thread's passage
          <button title="Accept it and change the new text in the editor" onClick={(event) => { event.stopPropagation(); change(edit) }}>Change</button>
        )}
        {edit.status === 'proposed' && <button class="rl-iconbtn" aria-label="Reject" title="Reject" onClick={() => send('reject')}><Icon name="reject" /></button>}
        {edit.status === 'applied' && <><span class="rl-done">Applied</span><button class="rl-iconbtn" aria-label="Revert" title="Revert" onClick={() => send('revert')}><Icon name="undo" /></button></>}
        {edit.status === 'rejected' && <><span class="rl-done">Rejected</span><button class="rl-iconbtn" aria-label="Undo" title="Undo" onClick={() => send('reopen')}><Icon name="undo" /></button></>}
      </div>
    </div>
  )
}

type Step = { tool?: string; label: string; detail?: string }
// steps saved before they had a tool were plain lines
const asStep = (step: Step | string): Step => (typeof step === 'string' ? { label: step } : step)
const KIND: Record<string, string> = { Read: 'read', Grep: 'search', Glob: 'search', WebSearch: 'web', WebFetch: 'web', StructuredOutput: 'answer' }

/** One step as a row: what kind of thing the AI did, then what it did it to. `live`: the step it is on now. */
function StepRow({ step, live }: { step: Step; live?: boolean }) {
  return (
    <li class={`rl-step rl-kind-${KIND[step.tool ?? ''] ?? 'other'}`}>
      {live ? <i class="rl-spin" /> : <span class="rl-stepdot" aria-hidden="true" />}
      <span class="rl-tool">{step.label}</span>
      {step.detail && <span class="rl-detail" title={step.detail}>{step.detail}</span>}
    </li>
  )
}

function Steps({ steps }: { steps: (Step | string)[] }) {
  const all = steps.map(asStep)
  const tools = all.filter((step) => step.tool && step.tool !== 'StructuredOutput')
  const counts = [...new Set(tools.map((step) => step.label))].map((label) => `${label} ${tools.filter((step) => step.label === label).length}`)
  return (
    <details class="rl-steps" onClick={(event) => event.stopPropagation()}>
      <summary>{all.length} step{all.length === 1 ? '' : 's'}{counts.length > 0 && <span class="rl-counts"> · {counts.join(', ')}</span>}</summary>
      <ol class="rl-steplist">{all.map((step) => <StepRow step={step} />)}</ol>
    </details>
  )
}

/** `manage`: resolve, reopen or delete the thread, or accept its waiting edits. A thread that is not `active` shows as a summary. */
export function ThreadCard({ thread, active, otherFile, onFocus, manage, change, act }: { thread: any; active: boolean; otherFile: boolean; onFocus: () => Promise<void>; manage: (action: string) => void; change: (edit: any) => void; act: Act }) {
  const [reply, setReply] = useState('')
  const card = useRef<HTMLElement>(null)
  // a thread picked in the text may be far down the list
  useEffect(() => { if (active) card.current!.scrollIntoView({ block: 'nearest' }) }, [active])
  const post = (url: string, body?: object) => act(() => api('POST', url, { thread: thread.id, ...body }))
  // a reply that failed to send stays in the box
  const sendReply = () => post('/api/reply', { text: reply }).then((sent) => sent && setReply(''))
  const onKey = onEnter(() => {
    if (reply.trim()) sendReply() // while the AI works, this steers it
    else if (thread.run) return
    else if (thread.status === 'open') manage('resolve')
  })
  const proposed = thread.edits.filter((e: any) => e.status === 'proposed' && !e.stale).length
  const outdated = thread.edits.some((e: any) => e.status === 'proposed' && e.stale)
  const last = thread.messages.findLast((message: any) => message.text)
  const orphaned = !otherFile && thread.quote && thread.at < 0
  /** Edits proposed with message `turn`; without one, those saved before turns were recorded. */
  const edits = (turn?: number) => thread.edits.filter((e: any) => e.turn === turn).map((edit: any) => <EditRow key={edit.id} thread={thread} edit={edit} change={change} act={act} />)

  return (
    <article
      ref={card}
      data-id={thread.id}
      class={`rl-thread ${active ? 'rl-active' : 'rl-compact'} rl-${thread.status}`}
      tabIndex={0}
      onClick={onFocus}
      // the keyboard's way to open a card; showing the passage puts the keyboard in the editor, so it is brought back
      onKeyDown={(event) => { if (event.key === 'Enter' && event.target === event.currentTarget) onFocus().then(() => card.current?.focus()) }}
    >
      <div class="rl-anchorline">
        {otherFile && <span class="rl-file">{thread.file}</span>}
        {thread.quote ? <q>{thread.quote.slice(0, 120)}{thread.quote.length > 120 ? '…' : ''}</q> : <span class="rl-file">Whole file</span>}
        {orphaned && <span class="rl-stale" title="The passage this thread was on has changed">Passage changed</span>}
      </div>
      {active ? (
        <>
          {thread.messages.map((message: any, turn: number) => (
            <>
              {message.steps?.length > 0 && <Steps steps={message.steps} />}
              {message.text && <p class={`rl-msg rl-${message.role}`}><span class="rl-sr">{message.role === 'ai' ? 'AI' : 'You'}: </span>{message.text}</p>}
              {message.warning && <p class="rl-msg rl-stale">{message.warning}</p>}
              {edits(turn)}
            </>
          ))}
          {thread.run && (
            <div class="rl-live" role="status">
              <ol class="rl-steplist">
                {thread.activity.slice(0, -1).map((step: Step | string) => <StepRow step={asStep(step)} />)}
                <StepRow live step={thread.run === 'queued' ? { label: 'Waiting for a free slot' } : asStep(thread.activity.at(-1) ?? { label: 'Thinking' })} />
              </ol>
              <button class="rl-iconbtn rl-link" aria-label="Stop" title="Stop" onClick={() => post('/api/stop')}><Icon name="stop" /></button>
            </div>
          )}
          {!thread.run && thread.activity.length > 0 && <Steps steps={thread.activity} />}
          {thread.error && <p class="rl-stale">The AI run failed: {thread.error}</p>}
          {!thread.run && thread.asked && (
            <div class="rl-row">
              {!thread.error && <span class="rl-done">Stopped before an answer.</span>}
              <button class="rl-iconbtn" aria-label="Retry" title="Retry" onClick={() => post('/api/retry')}><Icon name="retry" /></button>
            </div>
          )}
          {edits()}
          <div class="rl-reply" onClick={(event) => event.stopPropagation()}>
            <textarea
              rows={2}
              placeholder={thread.run ? 'Steer the AI while it works' : thread.status === 'open' ? 'Reply, or press Enter to resolve' : 'Reply'}
              value={reply}
              onInput={(event) => setReply(event.currentTarget.value)}
              onKeyDown={onKey}
            />
            <div class="rl-row">
              <button onClick={sendReply} disabled={!reply.trim()}>{thread.run ? 'Steer' : 'Reply'}</button>
              {proposed > 1 && <button onClick={() => manage('accept')}>Accept all {proposed}</button>}
              <span class="rl-grow" />
              <button class="rl-iconbtn rl-link" aria-label="Delete" title="Delete" onClick={() => confirm('Delete this thread? Applied edits stay in the text.') && manage('delete')}><Icon name="delete" /></button>
              {thread.status === 'open' ? <button class="rl-iconbtn" aria-label="Resolve" title="Resolve" onClick={() => manage('resolve')}><Icon name="resolve" /></button> : <button class="rl-iconbtn" aria-label="Reopen" title="Reopen" onClick={() => manage('reopen')}><Icon name="retry" /></button>}
            </div>
          </div>
        </>
      ) : (
        <>
          {last && <p class="rl-last"><span class="rl-sr">{last.role === 'ai' ? 'AI' : 'You'}: </span>{last.text}</p>}
          <div class="rl-row rl-badges">
            {thread.run && <span class="rl-now"><i class="rl-spin" /> Working</span>}
            {thread.error && <span class="rl-stale">Failed</span>}
            {!thread.run && !thread.error && thread.asked && <span class="rl-done">Stopped</span>}
            {proposed > 0 && <span class="rl-wait">{proposed} edit{proposed === 1 ? '' : 's'} waiting</span>}
            {outdated && <span class="rl-stale">Out of date</span>}
          </div>
        </>
      )}
    </article>
  )
}
