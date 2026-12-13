import { build } from 'esbuild'
import fs from 'node:fs'

await build({
  entryPoints: ['client/main.tsx'],
  bundle: true,
  format: 'esm',
  outfile: 'dist/bundle.js',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  sourcemap: true,
  logLevel: 'info',
})
for (const [from, to] of [
  ['client/index.html', 'dist/index.html'],
  ['client/style.css', 'dist/style.css'],
  ['node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'dist/pdf.worker.min.mjs'],
]) fs.copyFileSync(from, to)
