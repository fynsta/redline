/** Saves the editor's unsaved text; awaited before every change sent to the server. */
let flush: () => Promise<void> = async () => {}
export const setFlush = (save: () => Promise<void>) => { flush = save }

export async function api(method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<any> {
  if (method !== 'GET' && url !== '/api/file') await flush()
  const response = await fetch(url, method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? response.statusText)
  return data
}

/** Key handler of a chat box: Enter sends, Shift+Enter breaks the line. */
export const onEnter = (send: () => void) => (event: KeyboardEvent) => {
  // an IME confirms its text with Enter; Safari reports that one only as keyCode 229
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  if (!event.repeat) send()
}

export type Act =<T>(work: () => Promise<T>) => Promise<T | undefined>
