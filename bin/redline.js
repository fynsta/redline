#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { start } from '../server/main.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '4747' }, 'no-open': { type: 'boolean', default: false }, app: { type: 'boolean', default: false } },
})
// --app: started by the Mac app, which shows the page itself and holds the other end of stdin; that end closes when the app goes away, even in a crash
if (values.app) process.stdin.on('end', () => process.exit()).resume()
start(positionals[0] ?? '.', Number(values.port), !values['no-open'] && !values.app).catch((error) => {
  console.error(error.message)
  process.exit(1)
})
