// The PDF pane: pages drawn when scrolled into view, clicks reported in PDF points for SyncTeX, links followed.
import * as pdfjs from 'pdfjs-dist'

pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'

export function createPdfPane(container: HTMLElement, onClick: (page: number, x: number, y: number) => void) {
  let scale = 1
  let observer: IntersectionObserver | undefined
  let pdf: pdfjs.PDFDocumentProxy | undefined
  /** the pane width the pages were last fitted to */
  let width = 0
  /** where each followed internal link was clicked, in PDF points from the top of the document, for going back */
  const back: number[] = []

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
            addLinks(holder, page)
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

  /** Puts the page's link annotations over it: web links open in a tab, links into the document scroll there. */
  async function addLinks(holder: HTMLElement, page: pdfjs.PDFPageProxy) {
    const viewport = page.getViewport({ scale })
    for (const note of await page.getAnnotations()) {
      if (note.subtype !== 'Link' || (!note.url && !note.dest)) continue
      const [x1, y1, x2, y2] = note.rect
      const [left, top, right, bottom] = pdfjs.Util.normalizeRect([...viewport.convertToViewportPoint(x1, y1), ...viewport.convertToViewportPoint(x2, y2)])
      const link = document.createElement('a')
      link.className = 'rl-link'
      Object.assign(link.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` })
      if (note.url) {
        link.href = link.title = note.url
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
      } else {
        link.href = '#'
        link.onclick = (event) => {
          event.preventDefault()
          follow(note.dest)
        }
      }
      // a double click on a link still goes to the source
      link.ondblclick = (event) => event.preventDefault()
      holder.append(link)
    }
  }

  /** Scrolls to a named or explicit PDF destination and flashes it. */
  async function follow(dest: string | any[]) {
    if (!pdf) return
    const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest
    if (!explicit) return
    const [ref, { name: fit }, ...args] = explicit
    const index = typeof ref === 'number' ? ref : await pdf.getPageIndex(ref)
    const page = await pdf.getPage(index + 1)
    // the destination's top edge, null when it keeps the current one: XYZ left top zoom, FitH/FitBH top, FitR left bottom right top
    const top = fit === 'XYZ' ? args[1] : fit === 'FitH' || fit === 'FitBH' ? args[0] : fit === 'FitR' ? args[3] : null
    const y = top == null ? 0 : page.getViewport({ scale: 1 }).convertToViewportPoint(0, top)[1]
    back.push(container.scrollTop / scale)
    pane.goto(index + 1, Math.max(y, 0))
  }

  // the mouse's back button, or Alt+Left in the pane, returns from a followed link
  const goBack = () => {
    const top = back.pop()
    if (top !== undefined) container.scrollTop = top * scale
  }
  container.addEventListener('mouseup', (event) => event.button === 3 && goBack())
  container.addEventListener('keydown', (event) => {
    if (event.altKey && event.key === 'ArrowLeft') {
      event.preventDefault()
      goBack()
    }
  })
  container.tabIndex = -1

  // refit once a drag of the sash or of the window has settled
  let settle: number
  new ResizeObserver(() => {
    if (container.clientWidth === width) return
    clearTimeout(settle)
    settle = window.setTimeout(layout, 150)
  }).observe(container)

  const pane = {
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
  return pane
}
