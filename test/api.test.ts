import { test } from 'node:test'
import assert from 'node:assert/strict'
import { api } from '../client/api.ts'

test('an error response without a body names its status instead of failing to parse', async () => {
  globalThis.fetch = async () => new Response(null, { status: 404, statusText: 'Not Found' })
  await assert.rejects(api('POST', '/api/build'), { message: '404 Not Found' })
})

test('an error response with JSON reports its error', async () => {
  globalThis.fetch = async () => Response.json({ error: 'no such file' }, { status: 400 })
  await assert.rejects(api('GET', '/api/file'), { message: 'no such file' })
})
