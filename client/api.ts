/** Saves the editor's unsaved text; awaited before every change sent to the server. */
let flush: () => Promise<void> = async () => {}
export const setFlush = (save: () => Promise<void>) => { flush = save }
// the Mac app calls this before it quits or changes the project, so the last typing is not lost
;(globalThis as any).redlineFlush = () => flush()

export async function api(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<any> {
  if (method !== 'GET' && url !== '/api/file') await flush()
  const response = await fetch(url, method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  // 403, 404, 415 and 500 come with an empty body
  const data = response.headers.get('Content-Type')?.includes('json') ? await response.json() : {}
  if (!response.ok) throw new Error(data.error ?? `${response.status} ${response.statusText}`)
  return data
}

/** Saves what the server has at `url` as a file. */
export const download = (url: string, name: string) => Object.assign(document.createElement('a'), { href: url, download: name }).click()

/** Key handler of a chat box: Enter sends, Shift+Enter breaks the line. */
export const onEnter = (send: () => void) => (event: KeyboardEvent) => {
  // an IME confirms its text with Enter; Safari reports that one only as keyCode 229
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) send()
}

/** What a folder of the file tree shows: its subfolders, each with every path below it, and its own files. `dir` is '' or ends in '/', and starts every path. */
export function listDir(paths: string[], dir = '') {
  const folders = new Map<string, string[]>()
  const files: string[] = []
  for (const path of paths) {
    const slash = path.indexOf('/', dir.length)
    if (slash < 0) files.push(path)
    else {
      const folder = path.slice(0, slash + 1)
      folders.set(folder, [...(folders.get(folder) ?? []), path])
    }
  }
  return { folders: [...folders], files }
}

export type Act =<T>(work: () => Promise<T>) => Promise<T | undefined>

export type Command = { name: string; keys?: string; run: () => void }

/** The commands only the Mac app around the page can carry out, since it has the window and opens the folders; none in a browser. */
export function appCommands(): Command[] {
  const app = (globalThis as any).webkit?.messageHandlers?.redline
  if (!app) return []
  // the other folders the app has opened, which it sets before the page loads
  const recent: string[] = (globalThis as any).redlineRecent ?? []
  return [
    { name: 'Open folder…', keys: '⌘O', run: () => app.postMessage({ do: 'open' }) },
    ...recent.map((folder) => ({ name: `Open recent: ${folder}`, run: () => app.postMessage({ do: 'open', folder }) })),
    { name: 'Enter or leave full screen', keys: '⌃⌘F', run: () => app.postMessage({ do: 'fullscreen' }) },
  ]
}

/** The commands `query` finds: each of its words starts a word of the name, or is somewhere in it; the better matches first, else in the order given. */
export function matching(commands: Command[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const score = ({ name }: Command) => {
    const text = name.toLowerCase()
    let sum = text.startsWith(words.join(' ')) ? 1 : 0
    for (const word of words) {
      if (!text.includes(word)) return -1
      if (text.split(/[^\p{L}\p{N}]+/u).some((part) => part.startsWith(word))) sum += 2
    }
    return sum
  }
  return commands.map((command) => ({ command, score: score(command) })).filter((found) => found.score >= 0).sort((a, b) => b.score - a.score).map((found) => found.command)
}
