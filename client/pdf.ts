// The PDF pane: pages drawn when scrolled into view, clicks reported in PDF points for SyncTeX, links followed, zoom, search.
import * as pdfjs from 'pdfjs-dist'

pdfjs.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'

const MIN_ZOOM = 0.5
const MAX_ZOOM = 4

export function createPdfPane(container: HTMLElement, onClick: (page: number, x: number, y: number) => void, onZoom: (zoom: number) => void) {
  let scale = 1
  /** times the width that fits the pane */
  let zoom = 1
  let observer: IntersectionObserver | undefined
  let pdf: pdfjs.PDFDocumentProxy | undefined
  /** the pane width the pages were last fitted to */
  let width = 0
  /** where each followed internal link was clicked, in PDF points from the top of the document, for going back */
  const back: number[] = []
  /** the search's matches, each a page and boxes in PDF points from its top left, and the one shown */
  let hits: { page: number; boxes: { x: number; y: number; w: number; h: number }[] }[] = []
  let hit = -1
  /** each page's text, with where each of its text items starts in it; read once per PDF on the first search */
  let pageTexts: Promise<{ text: string; items: { at: number; str: string; x: number; y: number; w: number; h: number }[] }[]> | undefined

  /** Counts the layouts: one that a later one has overtaken leaves the pages alone. */
  let layouts = 0

  /** Draws a page into its holder; resolves once it can be seen. */
  async function draw(shown: pdfjs.PDFDocumentProxy, holder: HTMLElement, at: number) {
    holder.dataset.drawn = ''
    const page = await shown.getPage(Number(holder.dataset.page))
    const viewport = page.getViewport({ scale: at * devicePixelRatio })
    const canvas = document.createElement('canvas')
    canvas.width = viewport.width
    canvas.height = viewport.height
    holder.append(canvas)
    addLinks(holder, page, at)
    await page.render({ canvas, viewport }).promise
  }

  /**
   * Fits the pages to the pane's width. A hidden pane has none: it is fitted when it shows.
   * The old pages stay until the new ones in view are drawn, so a build does not flash white.
   */
  async function layout() {
    if (!pdf || !container.clientWidth) return
    const shown = pdf
    const run = ++layouts
    const first = await shown.getPage(1)
    if (run !== layouts) return
    width = container.clientWidth
    const next = ((width - 24) / first.getViewport({ scale: 1 }).width) * zoom
    // shortcut: every page gets the first page's size until drawn, fine for one paper format
    const viewport = first.getViewport({ scale: next })
    const pages: HTMLElement[] = []
    const watcher = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const holder = entry.target as HTMLElement
          if (entry.isIntersecting && !('drawn' in holder.dataset)) draw(shown, holder, next)
        }
      },
      { root: container, rootMargin: '600px' },
    )
    for (let number = 1; number <= shown.numPages; number++) {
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
    }
    // the same place in the document, whether the pages grew or the PDF is a new one
    const top = (container.scrollTop / scale) * next
    const pitch = viewport.height + 14
    const inView = pages.filter((_, index) => (index + 1) * pitch > top && index * pitch < top + container.clientHeight)
    const drawn = Promise.allSettled(inView.map((holder) => draw(shown, holder, next)))
    // a browser tab in the background draws nothing: waiting would leave the old PDF there until it is looked at
    if (!document.hidden) await drawn
    if (run !== layouts) return
    const scrollTop = container.scrollTop / scale
    observer?.disconnect()
    observer = watcher
    scale = next
    container.replaceChildren(...pages)
    container.scrollTop = scrollTop * scale
    for (const holder of pages) watcher.observe(holder)
    drawHits()
  }

  /** Puts the page's link annotations over it: web links open in a tab, links into the document scroll there. */
  async function addLinks(holder: HTMLElement, page: pdfjs.PDFPageProxy, at: number) {
    const viewport = page.getViewport({ scale: at })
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
        let wait: number
        link.onmouseenter = () => { wait = window.setTimeout(() => preview(link, note.dest), 350) }
        link.onmouseleave = () => {
          clearTimeout(wait)
          holder.querySelector('.rl-peek')?.remove()
        }
      }
      // a double click on a link still goes to the source
      link.ondblclick = (event) => event.preventDefault()
      holder.append(link)
    }
  }

  /** Where a named or explicit PDF destination points: its page, and PDF points from the page's top. */
  async function resolve(dest: string | any[]) {
    if (!pdf) return null
    const explicit = typeof dest === 'string' ? await pdf.getDestination(dest) : dest
    if (!explicit) return null
    const [ref, { name: fit }, ...args] = explicit
    const index = typeof ref === 'number' ? ref : await pdf.getPageIndex(ref)
    const page = await pdf.getPage(index + 1)
    // the destination's top edge, null when it keeps the current one: XYZ left top zoom, FitH/FitBH top, FitR left bottom right top
    const top = fit === 'XYZ' ? args[1] : fit === 'FitH' || fit === 'FitBH' ? args[0] : fit === 'FitR' ? args[3] : null
    const left = fit === 'XYZ' || fit === 'FitR' ? args[0] : null
    const [x, y] = page.getViewport({ scale: 1 }).convertToViewportPoint(left ?? 0, top ?? 0)
    return { page, x: left == null ? 0 : Math.max(x, 0), y: top == null ? 0 : Math.max(y, 0) }
  }

  /** Scrolls to a destination and flashes it. */
  async function follow(dest: string | any[]) {
    const to = await resolve(dest)
    if (!to) return
    back.push(container.scrollTop / scale)
    pane.goto(to.page.pageNumber, to.y)
  }

  /** Shows the place a link points to in a small window under it, while the mouse is on it. */
  async function preview(link: HTMLElement, dest: string | any[]) {
    const to = await resolve(dest)
    if (!to || !link.matches(':hover')) return
    const peek = document.createElement('div')
    peek.className = 'rl-peek'
    // at the pages' own size, cut around the target, as wide as fits under the link inside the page
    const holder = link.parentElement!
    const width = Math.min(480, holder.offsetWidth - 8)
    const viewport = to.page.getViewport({ scale: scale * devicePixelRatio })
    const canvas = peek.appendChild(document.createElement('canvas'))
    canvas.width = viewport.width
    canvas.height = viewport.height
    canvas.style.width = `${viewport.width / devicePixelRatio}px`
    canvas.style.top = `${16 - to.y * scale}px`
    canvas.style.left = `${Math.min(0, 16 - to.x * scale)}px`
    peek.style.top = `${link.offsetTop + link.offsetHeight + 4}px`
    peek.style.left = `${Math.max(4, Math.min(link.offsetLeft, holder.offsetWidth - width - 4))}px`
    peek.style.width = `${width}px`
    holder.querySelector('.rl-peek')?.remove()
    holder.append(peek)
    to.page.render({ canvas, viewport })
  }

  /** Reads each page's text for searching, with where each text item sits on the page. */
  const readTexts = (shown: pdfjs.PDFDocumentProxy) =>
    Promise.all(Array.from({ length: shown.numPages }, async (_, index) => {
      const page = await shown.getPage(index + 1)
      const viewport = page.getViewport({ scale: 1 })
      let text = ''
      const items = []
      for (const item of (await page.getTextContent()).items) {
        if (!('str' in item)) continue
        const [x, baseline] = viewport.convertToViewportPoint(item.transform[4], item.transform[5])
        const h = item.height || Math.hypot(item.transform[2], item.transform[3])
        items.push({ at: text.length, str: item.str, x, y: baseline - h, w: item.width, h })
        text += item.str + (item.hasEOL ? ' ' : '')
      }
      return { text: text.toLowerCase(), items }
    }))

  /** Marks the search's matches on the pages, the one shown stronger. */
  function drawHits() {
    for (const old of container.querySelectorAll('.rl-hit')) old.remove()
    hits.forEach((match, index) => {
      const holder = container.querySelector(`[data-page="${match.page}"]`)
      for (const box of match.boxes) {
        const mark = document.createElement('div')
        mark.className = index === hit ? 'rl-hit on' : 'rl-hit'
        Object.assign(mark.style, { left: `${box.x * scale}px`, top: `${box.y * scale}px`, width: `${box.w * scale}px`, height: `${box.h * scale}px` })
        holder?.append(mark)
      }
    })
  }

  // Ctrl+wheel and a trackpad's pinch zoom the pages, refitted once the gesture settles
  let zooming: number
  container.addEventListener('wheel', (event) => {
    if (!event.ctrlKey) return
    event.preventDefault()
    zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * Math.exp(-event.deltaY / 200)))
    onZoom(zoom)
    clearTimeout(zooming)
    zooming = window.setTimeout(layout, 120)
  }, { passive: false })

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
      pageTexts = undefined
      hits = []
      hit = -1
      await layout()
    },
    /** Sets the zoom, 1 for the pane's width. */
    setZoom(to: number) {
      zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, to))
      onZoom(zoom)
      layout()
    },
    /** Finds `query` in the PDF, case ignored, and shows the first match from the page in view: how many there are, and its number. */
    async search(query: string) {
      const shown = pdf
      if (!shown) return { count: 0, at: 0 }
      pageTexts ??= readTexts(shown)
      const pages = await pageTexts
      const needle = query.toLowerCase().trim()
      hits = []
      if (needle) {
        pages.forEach(({ text, items }, index) => {
          for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
            const end = at + needle.length
            // each text item the match covers, cut to the part of it that matches, by its share of the characters
            const boxes = items.filter((item) => item.at < end && item.at + item.str.length > at && item.str.length).map((item) => {
              const from = Math.max(at - item.at, 0) / item.str.length
              const to = Math.min(end - item.at, item.str.length) / item.str.length
              return { x: item.x + item.w * from, y: item.y, w: item.w * (to - from), h: item.h }
            })
            hits.push({ page: index + 1, boxes })
          }
        })
      }
      const inView = pane.spot()?.page ?? 1
      hit = hits.length ? Math.max(0, hits.findIndex((match) => match.page >= inView)) : -1
      return { count: hits.length, at: pane.step(0) }
    },
    /** Shows the next match (1), the previous one (-1) or the current one again (0); returns its number from 1. */
    step(by: number) {
      if (!hits.length) {
        drawHits()
        return 0
      }
      hit = (hit + by + hits.length) % hits.length
      drawHits()
      const match = hits[hit]
      const holder = container.querySelector<HTMLElement>(`[data-page="${match.page}"]`)
      if (holder && match.boxes[0]) container.scrollTop = holder.offsetTop + match.boxes[0].y * scale - container.clientHeight / 3
      return hit + 1
    },
    /** Scrolls to a point (PDF points from the top left of `page`) and flashes a line there; not at all with `onlyIfHidden` while it is in view. */
    goto(page: number, y: number, onlyIfHidden = false) {
      const holder = container.querySelector<HTMLElement>(`[data-page="${page}"]`)
      if (!holder) return
      const top = holder.offsetTop + y * scale - container.scrollTop
      if (onlyIfHidden && top > 40 && top < container.clientHeight - 40) return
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
