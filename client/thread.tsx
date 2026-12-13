import { useEffect, useRef, useState } from 'preact/hooks'
import { api, onEnter, type Act } from './api.ts'
import { diffWords } from '../server/text.ts'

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
        {edit.status === 'proposed' && !edit.stale && <button class="rl-primary" onClick={() => send('accept')}>Accept</button>}
        {edit.status === 'proposed' && !edit.stale && (
          // not a click on the card: that would move the cursor to the thread's passage
          <button title="Accept it and change the new text in the editor" onClick={(event) => { event.stopPropagation(); change(edit) }}>Change</button>
        )}
        {edit.status === 'proposed' && <button onClick={() => send('reject')}>Reject</button>}
        {edit.status === 'applied' && <><span class="rl-done">Applied</span><button onClick={() => send('revert')}>Revert</button></>}
        {edit.status === 'rejected' && <><span class="rl-done">Rejected</span><button onClick={() => send('reopen')}>Undo</button></>}
      </div>
    </div>
  )
}

function Steps({ lines }: { lines: string[] }) {
  return (
    <details class="rl-steps" onClick={(event) => event.stopPropagation()}>
      <summary>{lines.length} step{lines.length === 1 ? '' : 's'}</summary>
      <ol>{lines.map((line) => <li>{line}</li>)}</ol>
    </details>
  )
}

export function ThreadCard({ thread, active, otherFile, onFocus, change, act }: { thread: any; active: boolean; otherFile: boolean; onFocus: () => void; change: (edit: any) => void; act: Act }) {
  const [reply, setReply] = useState('')
  const card = useRef<HTMLElement>(null)
  // a thread picked in the text may be far down the list
  useEffect(() => { if (active) card.current!.scrollIntoView({ block: 'nearest' }) }, [active])
  const setStatus = (status: string) => act(() => api('POST', '/api/thread', { thread: thread.id, status }))
  // a reply that failed to send stays in the box
  const sendReply = () => act(() => api('POST', '/api/reply', { thread: thread.id, text: reply })).then((sent) => sent && setReply(''))
  const onKey = onEnter(() => {
    if (thread.run) return // typed ahead while the AI works: kept for when it is done
    if (reply.trim()) sendReply()
    else if (thread.status === 'open') setStatus('resolved')
  })
  const proposed = thread.edits.filter((e: any) => e.status === 'proposed' && !e.stale).length
  const orphaned = !otherFile && thread.quote && thread.at < 0
  /** Edits proposed with message `turn`; without one, those saved before turns were recorded. */
  const edits = (turn?: number) => thread.edits.filter((e: any) => e.turn === turn).map((edit: any) => <EditRow key={edit.id} thread={thread} edit={edit} change={change} act={act} />)

  return (
    <article ref={card} class={`rl-thread ${active ? 'rl-active' : ''} rl-${thread.status}`} onClick={onFocus}>
      <div class="rl-anchorline">
        {otherFile && <span class="rl-file">{thread.file}</span>}
        {thread.quote ? <q>{thread.quote.slice(0, 120)}{thread.quote.length > 120 ? '…' : ''}</q> : <span class="rl-file">Whole file</span>}
        {orphaned && <span class="rl-stale" title="The passage this thread was on has changed">Passage changed</span>}
      </div>
      {thread.messages.map((message: any, turn: number) => (
        <>
          {message.steps?.length > 0 && <Steps lines={message.steps} />}
          {message.text && <p class={`rl-msg rl-${message.role}`}><span class="rl-sr">{message.role === 'ai' ? 'AI' : 'You'}: </span>{message.text}</p>}
          {message.warning && <p class="rl-msg rl-stale">{message.warning}</p>}
          {edits(turn)}
        </>
      ))}
      {thread.run && (
        <div class="rl-live" role="status">
          {thread.activity.slice(0, -1).map((line: string) => <div>{line}</div>)}
          <div class="rl-now"><i class="rl-spin" /> {thread.run === 'queued' ? 'Waiting for a free slot' : (thread.activity.at(-1) ?? 'Thinking')}</div>
        </div>
      )}
      {!thread.run && thread.activity.length > 0 && <Steps lines={thread.activity} />}
      {thread.error && <p class="rl-stale">The AI run failed: {thread.error}</p>}
      {edits()}
      {active && (
        <div class="rl-reply" onClick={(event) => event.stopPropagation()}>
          <textarea
            rows={2}
            placeholder={thread.status === 'open' ? 'Reply, or press Enter to resolve' : 'Reply'}
            value={reply}
            onInput={(event) => setReply(event.currentTarget.value)}
            onKeyDown={onKey}
          />
          <div class="rl-row">
            <button onClick={sendReply} disabled={!reply.trim() || !!thread.run}>Reply</button>
            {proposed > 1 && <button onClick={() => act(() => api('POST', '/api/accept-all', { thread: thread.id }))}>Accept all {proposed}</button>}
            <span class="rl-grow" />
            <button class="rl-link" onClick={() => confirm('Delete this thread? Applied edits stay in the text.') && setStatus('deleted')}>Delete</button>
            {thread.status === 'open' ? <button onClick={() => setStatus('resolved')}>Resolve</button> : <button onClick={() => setStatus('open')}>Reopen</button>}
          </div>
        </div>
      )}
    </article>
  )
}
