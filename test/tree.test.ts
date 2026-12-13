import { test } from 'node:test'
import assert from 'node:assert/strict'
import { listDir } from '../client/api.ts'

test('listDir: a folder shows its subfolders with everything below them, then its own files', () => {
  const paths = ['a.tex', 'ch/intro.tex', 'ch/sub/deep.tex', 'ch/z.tex', 'notes.md']
  assert.deepEqual(listDir(paths), { folders: [['ch/', ['ch/intro.tex', 'ch/sub/deep.tex', 'ch/z.tex']]], files: ['a.tex', 'notes.md'] })
  assert.deepEqual(listDir(['ch/intro.tex', 'ch/sub/deep.tex', 'ch/z.tex'], 'ch/'), { folders: [['ch/sub/', ['ch/sub/deep.tex']]], files: ['ch/intro.tex', 'ch/z.tex'] })
  assert.deepEqual(listDir([]), { folders: [], files: [] })
})
