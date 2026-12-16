#!/usr/bin/env node
// Stand-in for `claude -p` while the real CLI is signed out: answers from the prompt alone.
import fs from 'node:fs'
import readline from 'node:readline'
const a = process.argv.slice(2)
const arg = (n) => a[a.indexOf(n) + 1]
// the prompt is the first message on stdin; later ones steer the run
const messages = []
const lines = readline.createInterface({ input: process.stdin })
lines.on('line', (line) => {
  const message = JSON.parse(line)
  messages.push(message.message.content)
  // as the real CLI does with priority "now": the running turn ends without an answer, and a new one goes on
  if (message.priority === 'now') console.log(JSON.stringify({ type: 'result', is_error: false, subtype: 'success' }))
})
await new Promise((r) => lines.once('line', r))
const prompt = messages[0], schema = JSON.parse(arg('--json-schema'))
const out = (o) => console.log(JSON.stringify(o))
const tool = (name, input) => out({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let answer
if (schema.properties.message) answer = { message: 'Tighten the introduction\n\nStub message written by the fake CLI.' }
else if (schema.properties.resolutions) {
  if (prompt.includes('ASKME') ) answer = { question: 'Both sides rewrote the same sentence. Which wording do you want?', summary: '', resolutions: [] }
  else answer = { question: '', summary: 'Kept both sides.', resolutions: [...(fs.existsSync('.merge-ids') ? fs.readFileSync('.merge-ids','utf8') : prompt).matchAll(/<conflict id="([^"]+)">\n<ours>\n([\s\S]*?)<\/ours>[\s\S]*?<theirs>\n([\s\S]*?)<\/theirs>/g)].map((m) => ({ id: m[1], text: m[2] + m[3] })) }
  if (prompt.includes('<conflict')) fs.writeFileSync('.merge-ids', prompt.replace('ASKME', ''))
} else {
  const file = prompt.match(/Thread \S+ (?:on|review) (\S+?)(?:,| \(|\n)/)[1]
  tool('Read', { file_path: process.cwd() + '/' + file }); await sleep(1500)
  tool('WebSearch', { query: 'imbalance price definition' }); await sleep(1500)
  const passage = prompt.match(/<passage>\n([\s\S]*?)\n<\/passage>/)?.[1]
  if (/Thread \S+: review /.test(prompt)) {
    const line = fs.readFileSync(file, 'utf8').split('\n').find((l) => l.length > 40 && !l.startsWith('\\') && !l.startsWith('%'))
    answer = { reply: 'One point.', edits: [], comments: [{ file, quote: line.slice(0, 40), text: 'This opening is slow.', edits: [{ file, old: line.slice(0, 40), new: line.slice(0, 40).toUpperCase() }] }] }
  } else answer = { reply: passage ? 'Shortened it.' : 'Noted.', edits: passage ? [{ file, old: passage, new: passage.split(' ').slice(0, -1).join(' ') + ' [edited]' }] : [], comments: [] }
}
if (answer.reply && messages.length > 1) answer.reply += ` (Also read: ${messages.slice(1).map((m) => m.split('\n').at(-1)).join('; ')})`
tool('StructuredOutput', answer)
out({ type: 'result', is_error: false, result: '', structured_output: answer })
