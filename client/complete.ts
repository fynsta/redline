// LaTeX completion: commands and math after a backslash, environments in \begin{}, labels in \ref{}, bib keys and Zotero's entries in \cite{}, files in \input{} and \includegraphics{}.
import { insertCompletionText, pickedCompletion, snippet, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'
import { api } from './api.ts'
import { folderOf, isCite, isFile, isRef, texNames, type TexNames } from '../server/text.ts'

const COMMANDS = `section subsection subsubsection paragraph chapter part label ref eqref cref Cref autoref pageref cite citep citet
textbf textit emph texttt textsc underline footnote item caption centering includegraphics input include usepackage url href
newline newpage clearpage noindent vspace hspace quad qquad left right big Big bigg Bigg text mathrm mathbf mathit mathcal
mathbb mathsf mathfrak boldsymbol operatorname alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa
lambda mu nu xi pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma
Upsilon Phi Psi Omega sum prod int iint oint lim limsup liminf sup inf max min argmax argmin log ln exp sin cos tan det
infty partial nabla cdot cdots ldots dots vdots ddots times div pm mp leq geq neq approx equiv sim simeq propto ll gg in
notin subset subseteq supset supseteq cup cap setminus emptyset forall exists neg land lor implies iff to mapsto rightarrow
leftarrow Rightarrow Leftarrow leftrightarrow Leftrightarrow uparrow downarrow langle rangle lfloor rfloor lceil rceil
mid parallel perp circ star dagger prime ell hbar Re Im top bot angle triangle square displaystyle tag nonumber notag`.split(/\s+/)

// commands with arguments: #{} is a place the cursor goes to next, Tab moves on
const SNIPPETS: Record<string, string> = {
  frac: '\\frac{#{}}{#{}}', dfrac: '\\dfrac{#{}}{#{}}', sqrt: '\\sqrt{#{}}', binom: '\\binom{#{}}{#{}}',
  hat: '\\hat{#{}}', bar: '\\bar{#{}}', tilde: '\\tilde{#{}}', vec: '\\vec{#{}}', dot: '\\dot{#{}}', ddot: '\\ddot{#{}}',
  overline: '\\overline{#{}}', underbrace: '\\underbrace{#{}}_{#{}}', overset: '\\overset{#{}}{#{}}',
  begin: '\\begin{#{env}}\n\t#{}\n\\end{#{env}}',
}

const ENVS = `equation equation* align align* gather gather* multline split cases matrix pmatrix bmatrix vmatrix figure figure*
table table* tabular itemize enumerate description center flushleft flushright quote abstract theorem lemma proposition
corollary definition remark example proof minipage verbatim frame`.split(/\s+/)

/** The project's names as last fetched; `loaded` is false until the first fetch is back. */
export const known: { names: TexNames; loaded: boolean } = { names: texNames([]), loaded: false }
let stale = true
let fetching: Promise<unknown> = Promise.resolve()
/** Has the names fetched again when they are next asked for: a file of the project changed. */
export const namesStale = () => { stale = true }
/** The project's names; a fetch on its way is waited for. */
export async function projectNames() {
  if (stale) {
    stale = false
    fetching = fetch('/api/tex/names').then((r) => (r.ok ? r.json() : Promise.reject())).then((names) => Object.assign(known, { names, loaded: true }), namesStale)
  }
  await fetching
  return known.names
}

const unique = (words: string[]) => [...new Set(words)]

/** Zotero's entries under keys the project does not have, each copied into the project's .bib when picked; or what keeps them away. */
async function zoteroOptions(taken: Set<string>): Promise<Completion[]> {
  const { entries, hint }: { entries: { key: string; info: string }[]; hint: string } = await api('GET', '/api/zotero').catch(() => ({ entries: [], hint: '' }))
  return [
    ...entries.filter((entry) => !taken.has(entry.key)).map((entry): Completion => ({
      label: entry.key,
      type: 'text',
      detail: 'Zotero',
      info: entry.info || undefined,
      // the key is written at once; the server tells of the changed .bib as of any file, and the checks then know the key
      apply: (view, completion, from, to) => {
        view.dispatch({ ...insertCompletionText(view.state, entry.key, from, to), annotations: pickedCompletion.of(completion) })
        api('POST', '/api/zotero/cite', { key: entry.key }).catch((error) => alert(error.message))
      },
    })),
    // said in the list, where the entries would be; picking it writes nothing
    ...(hint ? [{ label: hint, type: 'text', apply: '', boost: -99 }] : []),
  ]
}

export async function texCompletions(context: CompletionContext): Promise<CompletionResult | null> {
  // inside the braces of a command, after its { or a comma: \cite{a,b|
  const arg = context.matchBefore(/\\([A-Za-z]+)\*?(?:\[[^\]]*\])*\{[^{}\\]*$/)
  if (arg) {
    const command = /\\([A-Za-z]+)/.exec(arg.text)![1]
    const from = arg.to - /[^{,\s]*$/.exec(arg.text)![0].length
    const project = await projectNames()
    if (isFile(command)) {
      // as LaTeX looks for them: from the root's folder, and an image from \graphicspath's folders too
      const folder = folderOf(project.root ?? '')
      const tex = command !== 'includegraphics'
      const options = project.files
        .filter((file) => file.startsWith(folder) && file.endsWith('.tex') === tex && file !== project.root)
        .map((file) => file.slice(folder.length))
        .map((file) => ({ label: tex ? file.replace(/\.tex$/, '') : file.slice(project.graphicsPaths.find((path) => path && file.startsWith(path))?.length ?? 0), type: 'text' }))
      return { from: arg.from + arg.text.lastIndexOf('{') + 1, options, validFor: /^[^{}]*$/ }
    }
    let options: Completion[]
    if (command === 'begin' || command === 'end') {
      options = unique([...project.envs, ...ENVS]).map((env) => ({
        label: env,
        type: 'type',
        // \begin{name} gets its \end, past the } that bracket closing put in
        // with a cursor in both names, as F2 puts them, the \end is there
        apply: command === 'begin' && context.state.selection.ranges.length === 1
          ? (view, completion, from, to) => snippet(`${env}}\n\t#{}\n\\end{${env}}`)(view, completion, from, view.state.sliceDoc(to, to + 1) === '}' ? to + 1 : to)
          : env,
      }))
    } else if (isRef(command)) options = project.labels.map((label) => ({ label: label.name, type: 'variable', detail: label.file, info: label.context }))
    else if (isCite(command)) {
      options = [...project.keys.map((key) => ({ label: key.name, type: 'text', info: key.info || undefined })), ...(await zoteroOptions(new Set(project.keys.map((key) => key.name))))]
    } else return null
    return { from, options, validFor: /^[^{},\s]*$/ }
  }
  const word = context.matchBefore(/\\[A-Za-z]*$/)
  if (!word) return null
  const { commands } = await projectNames()
  const options: Completion[] = unique([...commands, ...COMMANDS, ...Object.keys(SNIPPETS)]).map((name) =>
    SNIPPETS[name]
      ? { label: '\\' + name, type: 'function', detail: SNIPPETS[name].slice(name.length + 1).replace(/#\{[^}]*\}/g, '…').split('\n')[0], apply: snippet(SNIPPETS[name]) }
      : { label: '\\' + name, type: commands.includes(name) ? 'variable' : 'keyword' },
  )
  return { from: word.from, options, validFor: /^\\[A-Za-z]*$/ }
}
