/** Saves the editor's unsaved text; awaited before every change sent to the server. */
let flush: () => Promise<void> = async () => {}
export const setFlush = (save: () => Promise<void>) => { flush = save }

export async function api(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<any> {
  if (method !== 'GET' && url !== '/api/file') await flush()
  const response = await fetch(url, method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  // 403, 404, 415 and 500 come with an empty body
  const data = response.headers.get('Content-Type')?.includes('json') ? await response.json() : {}
  if (!response.ok) throw new Error(data.error ?? `${response.status} ${response.statusText}`)
  return data
}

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
