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
  ['node_modules/katex/dist/katex.min.css', 'dist/katex.min.css'],
]) fs.copyFileSync(from, to)
// the fonts katex.min.css asks for, beside it
fs.cpSync('node_modules/katex/dist/fonts', 'dist/fonts', { recursive: true, filter: (file) => !/\.(ttf|woff)$/.test(file) })
