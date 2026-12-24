import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'

test('--app: the server stops when the app that started it goes away', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'redline-test-'))
  // port 0: any free one
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'bin', 'redline.js'), root, '--port', '0', '--app'], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exit = once(child, 'exit')
  try {
    // a server that fails to start ends the test instead of leaving it waiting
    const started = await Promise.race([once(child.stdout, 'data'), exit.then(([code]) => `exited with ${code}`)])
    assert.match(String(started), /http:\/\/localhost/)
    // the app holds the other end of stdin, which closes when the app quits or crashes
    child.stdin.end()
    assert.equal((await exit)[0], 0)
  } finally {
    child.kill()
  }
})
