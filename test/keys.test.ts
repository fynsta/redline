import { test } from 'node:test'
import assert from 'node:assert/strict'
import { onEnter } from '../client/api.ts'

function press(init: Partial<KeyboardEvent>) {
  let sent = 0
  let prevented = false
  onEnter(() => sent++)({ key: 'Enter', preventDefault: () => { prevented = true }, ...init } as KeyboardEvent)
  return { sent, prevented }
}

test('onEnter: Enter sends; Shift+Enter, an IME, a held key and other keys do not', () => {
  assert.deepEqual(press({}), { sent: 1, prevented: true })
  assert.deepEqual(press({ metaKey: true }), { sent: 1, prevented: true })
  assert.deepEqual(press({ shiftKey: true }), { sent: 0, prevented: false })
  assert.deepEqual(press({ isComposing: true }), { sent: 0, prevented: false })
  assert.deepEqual(press({ keyCode: 229 }), { sent: 0, prevented: false })
  assert.deepEqual(press({ key: 'a' }), { sent: 0, prevented: false })
  // a held Enter must neither send twice nor fill the box with line breaks
  assert.deepEqual(press({ repeat: true }), { sent: 0, prevented: true })
})
