#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { start } from '../server/main.ts'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { port: { type: 'string', default: '4747' }, 'no-open': { type: 'boolean', default: false } },
})
start(positionals[0] ?? '.', Number(values.port), !values['no-open']).catch((error) => {
  console.error(error.message)
  process.exit(1)
})
