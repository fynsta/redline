import { test } from 'node:test'
import assert from 'node:assert/strict'
import { api, appCommands } from '../client/api.ts'

test('an error response without a body names its status instead of failing to parse', async () => {
  globalThis.fetch = async () => new Response(null, { status: 404, statusText: 'Not Found' })
  await assert.rejects(api('POST', '/api/build'), { message: '404 Not Found' })
})

test('an error response with JSON reports its error', async () => {
  globalThis.fetch = async () => Response.json({ error: 'no such file' }, { status: 400 })
  await assert.rejects(api('GET', '/api/file'), { message: 'no such file' })
})

test('appCommands: what the Mac app can do is offered inside it, and nowhere else', () => {
  assert.deepEqual(appCommands(), [])

  const asked: unknown[] = []
  Object.assign(globalThis, { webkit: { messageHandlers: { redline: { postMessage: (ask: unknown) => asked.push(ask) } } }, redlineRecent: ['~/thesis'] })
  try {
    const commands = appCommands()
    assert.deepEqual(commands.map((command) => command.name), ['Open folder…', 'Open recent: ~/thesis', 'Enter or leave full screen'])
    for (const command of commands) command.run()
    assert.deepEqual(asked, [{ do: 'open' }, { do: 'open', folder: '~/thesis' }, { do: 'fullscreen' }])
  } finally {
    Object.assign(globalThis, { webkit: undefined, redlineRecent: undefined })
  }
})
