import { useEffect, useRef, useState } from 'preact/hooks'
import { matching, type Command } from './api.ts'

const RECENT = 'rl-recent'
const recent = (): string[] => { try { return JSON.parse(localStorage[RECENT]) } catch { return [] } }

/** The command menu: every action and every file, found by typing; the ones used last come first. */
export function Palette({ commands, close }: { commands: Command[]; close: () => void }) {
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const list = useRef<HTMLUListElement>(null)
  const last = recent()
  const rank = ({ name }: Command) => (last.includes(name) ? last.indexOf(name) : last.length)
  const found = matching([...commands].sort((a, b) => rank(a) - rank(b)), query)
  useEffect(() => { list.current?.children[at]?.scrollIntoView({ block: 'nearest' }) }, [at])
  const run = (command?: Command) => {
    if (!command) return
    localStorage[RECENT] = JSON.stringify([command.name, ...last.filter((name) => name !== command.name)].slice(0, 5))
    close()
    command.run()
  }
  return (
    <div class="rl-backdrop rl-palette" onClick={(event) => event.target === event.currentTarget && close()}>
      <div role="dialog" aria-label="Commands">
        <input
          ref={(input) => { input?.focus() }}
          role="combobox"
          aria-expanded="true"
          aria-controls="rl-commands"
          aria-activedescendant={found[at] && `rl-command-${at}`}
          aria-label="Command"
          placeholder="Type a command or a file name"
          value={query}
          onInput={(event) => { setQuery(event.currentTarget.value); setAt(0) }}
          onKeyDown={(event) => {
            const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
            if (step && found.length) setAt((at + step + found.length) % found.length)
            else if (event.key === 'Enter' && !event.isComposing) run(found[at])
            else if (event.key === 'Escape') close()
            else if (event.key !== 'Tab') return
            event.preventDefault()
          }}
        />
        <ul ref={list} id="rl-commands" role="listbox" aria-label="Commands">
          {found.map((command, i) => (
            <li id={`rl-command-${i}`} role="option" aria-selected={i === at} onPointerMove={() => i !== at && setAt(i)} onClick={() => run(command)}>
              <span>{command.name}</span>{command.keys && <kbd>{command.keys}</kbd>}
            </li>
          ))}
        </ul>
        {!found.length && <p class="rl-hint">No command matches.</p>}
      </div>
    </div>
  )
}
