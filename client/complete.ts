// LaTeX completion: commands and math after a backslash, environments in \begin{}, labels in \ref{}, bib keys in \cite{}.
import { snippet, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete'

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

type Names = { labels: string[]; keys: string[]; commands: string[]; envs: string[] }
let names: Names = { labels: [], keys: [], commands: [], envs: [] }
let fetched = 0
/** The project's names, fetched again when a few seconds old: labels change as you type. */
async function projectNames() {
  if (Date.now() - fetched > 3000) {
    fetched = Date.now()
    names = await fetch('/api/tex/names').then((r) => r.json()).catch(() => names)
  }
  return names
}

const unique = (words: string[]) => [...new Set(words)]

export async function texCompletions(context: CompletionContext): Promise<CompletionResult | null> {
  // inside the braces of a command, after its { or a comma: \cite{a,b|
  const arg = context.matchBefore(/\\([A-Za-z]+)\*?\{[^{}\\]*$/)
  if (arg) {
    const command = /\\([A-Za-z]+)/.exec(arg.text)![1]
    const from = arg.to - /[^{,\s]*$/.exec(arg.text)![0].length
    const project = await projectNames()
    let options: Completion[]
    if (command === 'begin' || command === 'end') {
      options = unique([...project.envs, ...ENVS]).map((env) => ({
        label: env,
        type: 'type',
        // \begin{name} gets its \end, past the } that bracket closing put in
        apply: command === 'begin'
          ? (view, completion, from, to) => snippet(`${env}}\n\t#{}\n\\end{${env}}`)(view, completion, from, view.state.sliceDoc(to, to + 1) === '}' ? to + 1 : to)
          : env,
      }))
    } else if (/ref$/i.test(command)) options = project.labels.map((label) => ({ label, type: 'variable' }))
    else if (/cite/i.test(command)) options = project.keys.map((key) => ({ label: key, type: 'text' }))
    else return null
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
