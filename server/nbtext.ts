// git's textconv for notebooks (see git.ts): prints the notebook at the given path as the text the editor shows.
import fs from 'node:fs'
import { parse, toText } from './notebook.ts'

const raw = fs.readFileSync(process.argv[2], 'utf8')
// a file that is no notebook, as one with conflict markers, is shown as it is
// the line break at the end spares every diff a "No newline at end of file"
try { process.stdout.write(toText(parse(raw)).replace(/\n?$/, '\n')) } catch { process.stdout.write(raw) }
