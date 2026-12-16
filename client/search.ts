// Cmd+F: a compact find-and-replace bar on top of the editor, in place of CodeMirror's stock panel.
import { SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, search, setSearchQuery } from '@codemirror/search'
import { EditorView, runScopeHandlers, type Panel, type ViewUpdate } from '@codemirror/view'

/** Counting stops here, so a one-letter search in a long file stays quick. */
const MAX_COUNT = 1000

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string>, ...kids: (Node | string)[]) {
  const node = document.createElement(tag)
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
  node.append(...kids)
  return node
}

function panel(view: EditorView): Panel {
  let query = getSearchQuery(view.state)
  const field = (name: string, value: string) => {
    const input = el('input', { class: 'rl-search-field', name, placeholder: name, 'aria-label': name })
    input.value = value
    input.addEventListener('input', () => commit(input === find))
    return input
  }
  const button = (text: string, title: string, run: () => void) => {
    const node = el('button', { type: 'button', title, 'aria-label': title }, text)
    node.addEventListener('click', run)
    return node
  }
  const toggle = (text: string, title: string, on: boolean) => {
    const node = button(text, title, () => { node.ariaPressed = String(node.ariaPressed !== 'true'); commit(true) })
    node.ariaPressed = String(on)
    return node
  }
  const find = field('Find', query.search)
  find.setAttribute('main-field', 'true')
  const replace = field('Replace', query.replace)
  const matchCase = toggle('Aa', 'Match case', query.caseSensitive)
  const word = toggle('W', 'Whole word', query.wholeWord)
  const regexp = toggle('.*', 'Regular expression', query.regexp)
  const count = el('span', { class: 'rl-search-count', 'aria-live': 'polite' })

  /** Takes the fields into the editor's query; `jump` selects the first match from the cursor on, as you type. */
  function commit(jump: boolean) {
    const next = new SearchQuery({ search: find.value, replace: replace.value, caseSensitive: matchCase.ariaPressed === 'true', wholeWord: word.ariaPressed === 'true', regexp: regexp.ariaPressed === 'true' })
    if (next.eq(query)) return
    query = next
    const from = view.state.selection.main.from
    const match = next.valid && jump ? (next.getCursor(view.state, from).next().value ?? next.getCursor(view.state).next().value) : undefined
    view.dispatch({ effects: setSearchQuery.of(next), ...(match && { selection: { anchor: match.from, head: match.to }, scrollIntoView: true }) })
  }
  function recount() {
    find.ariaInvalid = String(!!find.value && !query.valid)
    if (!query.valid) return (count.textContent = '')
    const { from, to } = view.state.selection.main
    const cursor = query.getCursor(view.state)
    let total = 0
    let at = 0
    for (let match = cursor.next(); !match.done && total < MAX_COUNT; match = cursor.next()) {
      total++
      if (match.value.from === from && match.value.to === to) at = total
    }
    const many = total === MAX_COUNT ? `${MAX_COUNT}+` : String(total)
    count.textContent = !total ? 'No results' : at ? `${at} of ${many}` : many
  }

  const dom = el(
    'div',
    { class: 'rl-search' },
    el('div', { class: 'rl-search-row' }, find, count, matchCase, word, regexp, button('↑', 'Previous match (Shift+Enter)', () => findPrevious(view)), button('↓', 'Next match (Enter)', () => findNext(view)), button('×', 'Close (Esc)', () => closeSearchPanel(view))),
    el('div', { class: 'rl-search-row' }, replace, button('Replace', 'Replace this match (Enter)', () => replaceNext(view)), button('All', 'Replace all matches', () => replaceAll(view))),
  )
  dom.addEventListener('keydown', (event) => {
    // Esc and the editor's search keys
    if (runScopeHandlers(view, event, 'search-panel')) return event.preventDefault()
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    if (event.target === find) (event.shiftKey ? findPrevious : findNext)(view)
    else if (event.target === replace) replaceNext(view)
  })
  recount()

  return {
    dom,
    top: true,
    mount: () => find.select(),
    update(update: ViewUpdate) {
      const set = update.transactions.flatMap((tr) => tr.effects).findLast((effect) => effect.is(setSearchQuery))?.value as SearchQuery | undefined
      if (set && !set.eq(query)) {
        query = set
        find.value = set.search
        replace.value = set.replace
        matchCase.ariaPressed = String(set.caseSensitive)
        word.ariaPressed = String(set.wholeWord)
        regexp.ariaPressed = String(set.regexp)
      }
      if (set || update.docChanged || update.selectionSet) recount()
    },
  }
}

export const searchBar = search({ top: true, createPanel: panel })
