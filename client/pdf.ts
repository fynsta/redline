// The PDF pane: pages drawn when scrolled into view, clicks reported in PDF points for SyncTeX.
import * as pdfjs from 'pdfjs-dist'

pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'

export function createPdfPane(container: HTMLElement, onClick: (page: number, x: number, y: number) => void) {
  let scale = 1
  let observer: IntersectionObserver | undefined
  let pdf: pdfjs.PDFDocumentProxy | undefined
  /** the pane width the pages were last fitted to */
  let width = 0

  /** Fits the pages to the pane's width. A hidden pane has none: it is fitted when it shows. */
  async function layout() {
    if (!pdf || !container.clientWidth) return
    const shown = pdf
    const first = await shown.getPage(1)
    width = container.clientWidth
    // the same place in the document, whether the pages grew or the PDF is a new one
    const scrollTop = container.scrollTop / scale
    scale = (width - 24) / first.getViewport({ scale: 1 }).width
    const pages: HTMLElement[] = []
    observer?.disconnect()
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const holder = entry.target as HTMLElement
          if (!entry.isIntersecting || holder.querySelector('canvas')) continue
          const number = Number(holder.dataset.page)
          shown.getPage(number).then((page) => {
            const viewport = page.getViewport({ scale: scale * devicePixelRatio })
            const canvas = document.createElement('canvas')
            canvas.width = viewport.width
            canvas.height = viewport.height
            holder.append(canvas)
            page.render({ canvas, viewport })
          })
        }
      },
      { root: container, rootMargin: '600px' },
    )
    for (let number = 1; number <= shown.numPages; number++) {
      // shortcut: every page gets the first page's size until drawn, fine for one paper format
      const viewport = first.getViewport({ scale })
      const holder = document.createElement('div')
      holder.className = 'rl-page'
      holder.dataset.page = String(number)
      holder.style.width = `${viewport.width}px`
      holder.style.height = `${viewport.height}px`
      holder.ondblclick = (event) => {
        const box = holder.getBoundingClientRect()
        onClick(number, (event.clientX - box.left) / scale, (event.clientY - box.top) / scale)
      }
      pages.push(holder)
      observer.observe(holder)
    }
    container.replaceChildren(...pages)
    container.scrollTop = scrollTop * scale
  }

  // refit once a drag of the sash or of the window has settled
  let settle: number
  new ResizeObserver(() => {
    if (container.clientWidth === width) return
    clearTimeout(settle)
    settle = window.setTimeout(layout, 150)
  }).observe(container)

  return {
    async load(url: string) {
      pdf = await pdfjs.getDocument({ url }).promise
      await layout()
    },
    /** Scrolls to a point (PDF points from the top left of `page`) and flashes a line there. */
    goto(page: number, y: number) {
      const holder = container.querySelector<HTMLElement>(`[data-page="${page}"]`)
      if (!holder) return
      container.scrollTop = holder.offsetTop + y * scale - container.clientHeight / 3
      const flash = document.createElement('div')
      flash.className = 'rl-flash'
      flash.style.top = `${y * scale - 10}px`
      holder.append(flash)
      setTimeout(() => flash.remove(), 1500)
    },
    /** The point in view where `goto` puts a line, in the middle of its page: the page and PDF points from its top left. */
    spot() {
      const top = container.scrollTop + container.clientHeight / 3
      const holder = [...container.querySelectorAll<HTMLElement>('.rl-page')].findLast((page, index) => !index || page.offsetTop <= top)
      if (!holder) return null
      // between two pages: the end of the upper one
      const y = Math.min(Math.max(top - holder.offsetTop, 0), holder.offsetHeight)
      return { page: Number(holder.dataset.page), x: holder.offsetWidth / 2 / scale, y: y / scale }
    },
  }
}
