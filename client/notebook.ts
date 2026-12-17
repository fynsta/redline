// What a notebook cell shows besides its source: outputs, and HTML in a frame where no script runs.
import { Marked } from 'marked'
import katex from 'katex'

const tex = (text: string, displayMode: boolean) => katex.renderToString(text, { displayMode, throwOnError: false })
// LaTeX as Jupyter reads it in Markdown: $…$ in a line, $$…$$ and \begin{…}…\end{…} set apart.
// An opening $ is followed by no space and a closing one by no digit, so "$5 and $6" stays a price.
const INLINE = /^\$\$([\s\S]+?)\$\$|^\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)/
const BLOCK = /^\$\$([\s\S]+?)\$\$(?:\n|$)|^(\\begin\{([a-z]+\*?)\}[\s\S]+?\\end\{\3\})(?:\n|$)/
const markdown = new Marked({
  extensions: [
    {
      name: 'math',
      level: 'inline',
      start: (src) => src.indexOf('$'),
      tokenizer: (src) => {
        const found = INLINE.exec(src)
        if (found) return { type: 'math', raw: found[0], html: tex(found[1] ?? found[2], found[1] !== undefined) }
      },
      renderer: (token) => token.html,
    },
    {
      name: 'mathBlock',
      level: 'block',
      start: (src) => src.search(/\$\$|\\begin\{/),
      tokenizer: (src) => {
        const found = BLOCK.exec(src)
        if (found) return { type: 'mathBlock', raw: found[0], html: tex(found[1] ?? found[2], true) }
      },
      renderer: (token) => token.html,
    },
  ],
})
/** A text cell's Markdown as HTML, its LaTeX math set by KaTeX. */
export const render = (source: string) => markdown.parse(source) as string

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
  // the scheme as it is now; main.tsx tells the frames when Settings changes it
  el.srcdoc = `<style>:root{color-scheme:${document.documentElement.style.colorScheme || 'light dark'}}body{display:flow-root;margin:0;font:15px/1.6 Georgia,serif;color:light-dark(#1f2328,#eef1fb)}h1,h2,h3{line-height:1.25}code,pre{font:13px ui-monospace,monospace}img{max-width:100%}table{border-collapse:collapse;font:12.5px ui-monospace,monospace}td,th{padding:.2em .6em;text-align:right}.katex-display{overflow:auto hidden;padding:2px 0}</style><link rel="stylesheet" href="/katex.min.css">${html}`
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
  if (data['text/markdown']) return frame(render(joined(data['text/markdown'])), resized)
  // as SymPy shows a result: LaTeX with its own $ around it
  if (data['text/latex']) return frame(render(joined(data['text/latex'])), resized)
  return pre(joined(data['text/plain']))
}
