// What a notebook cell shows besides its source: outputs, and HTML in a frame where no script runs.
import { marked } from 'marked'

export type Cell = { type: string; source: string; count: number | null; outputs: any[]; busy: boolean }

/** Terminal output as text: without colour codes, and a line redrawn with \r (a progress bar) in its last state. */
export const plain = (text: string) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/^[^\n]*\r(?!\n|$)/gm, '')
// the format allows a string or a list of lines
const joined = (text: string | string[] | undefined) => [text ?? ''].flat().join('')

/**
 * HTML in a frame as tall as its content. Without allow-scripts nothing in it runs;
 * allow-same-origin only lets this page measure it. `resized` is called when its height changes.
 */
export function frame(html: string, resized: () => void) {
  const el = document.createElement('iframe')
  el.setAttribute('sandbox', 'allow-same-origin')
  // shortcut: the scheme is read when the frame is made, so a forced theme change shows after the file is opened again
  el.srcdoc = `<style>:root{color-scheme:${document.documentElement.style.colorScheme || 'light dark'}}body{display:flow-root;margin:0;font:15px/1.6 Georgia,serif;color:light-dark(#1f2328,#eef1fb)}h1,h2,h3{line-height:1.25}code,pre{font:13px ui-monospace,monospace}img{max-width:100%}table{border-collapse:collapse;font:12.5px ui-monospace,monospace}td,th{padding:.2em .6em;text-align:right}</style>${html}`
  el.addEventListener('load', () => {
    const { body, documentElement: root } = el.contentDocument!
    new ResizeObserver(() => {
      // room for the scrollbar of content wider than the frame
      el.style.height = `${body.offsetHeight + (root.scrollWidth > root.clientWidth ? 16 : 0)}px`
      resized()
    }).observe(body)
  })
  return el
}

/** One output of a code cell. */
export function outputDom(out: any, resized: () => void): HTMLElement {
  const pre = (text: string, cls = '') => Object.assign(document.createElement('pre'), { className: `rl-out ${cls}`, textContent: plain(text) })
  if (out.output_type === 'stream') return pre(joined(out.text), out.name === 'stderr' ? 'rl-err' : '')
  if (out.output_type === 'error') return pre((out.traceback ?? [`${out.ename}: ${out.evalue}`]).join('\n'), 'rl-err')
  const data = out.data ?? {}
  const image = ['image/png', 'image/jpeg'].find((mime) => data[mime])
  if (image) return Object.assign(document.createElement('img'), { className: 'rl-out', src: `data:${image};base64,${joined(data[image]).replace(/\s/g, '')}`, onload: resized })
  const rich = data['image/svg+xml'] ?? data['text/html']
  if (rich) return frame(joined(rich), resized)
  if (data['text/markdown']) return frame(marked.parse(joined(data['text/markdown'])) as string, resized)
  return pre(joined(data['text/plain']))
}
