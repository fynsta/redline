import { test } from 'node:test'
import assert from 'node:assert/strict'
import { locate, between, commonEnds, parseConflicts, resolveConflicts, parseWordDiff, reverseDiff, diffWords, fitDiff, statusWord, includeArgs, texNames, texOutline, warningsIn, scanTex, texUses, renameTex, countWords, fileExists, tidyBib, findIn, stripComments } from '../server/text.ts'

test('locate: unique, nearest to hint, ambiguous, absent', () => {
  assert.equal(locate('a b c', 'b'), 2)
  assert.equal(locate('x the y the z', 'the', 9), 8)
  assert.equal(locate('x the y the z', 'the', 0), 2)
  assert.equal(locate('x the y the z', 'the'), -1)
  assert.equal(locate('abc', 'q'), -1)
  assert.equal(locate('abc', ''), -1)
})

test('commonEnds does not overlap', () => {
  assert.deepEqual(commonEnds('the cat sat', 'the dog sat'), { prefix: 4, suffix: 4 })
  assert.deepEqual(commonEnds('aa', 'aaa'), { prefix: 2, suffix: 0 })
  assert.deepEqual(commonEnds('', 'x'), { prefix: 0, suffix: 0 })
})

const merged = `intro
<<<<<<< HEAD
mine
||||||| base
old
=======
theirs
>>>>>>> origin/main
middle
<<<<<<< HEAD
a
=======
b
>>>>>>> origin/main
`

test('parseConflicts reads diff3 and plain blocks', () => {
  const conflicts = parseConflicts(merged)
  assert.equal(conflicts.length, 2)
  assert.deepEqual([conflicts[0].ours, conflicts[0].base, conflicts[0].theirs], ['mine\n', 'old\n', 'theirs\n'])
  assert.deepEqual([conflicts[1].ours, conflicts[1].base, conflicts[1].theirs], ['a\n', null, 'b\n'])
  assert.equal(merged.slice(conflicts[1].start, conflicts[1].end).startsWith('<<<<<<< HEAD\na\n'), true)
})

test('resolveConflicts replaces each block and keeps the rest', () => {
  assert.equal(resolveConflicts(merged, ['both', '']), 'intro\nboth\nmiddle\n')
  assert.throws(() => resolveConflicts(merged, ['one']))
})

test('a ======= line outside a conflict is text', () => {
  assert.equal(parseConflicts('a\n=======\nb\n').length, 0)
})

test('parseWordDiff names the file and keeps words, line ends and hunks', () => {
  const porcelain = 'diff --git n.md n.md\nindex 8b97c1e..fb257ec 100644\n--- n.md\n+++ n.md\n@@ -1,2 +1,3 @@ some context\n The quick \n-brown\n+red\n  fox\n~\n+New line.\n~\n\\ No newline at end of file\n'
  assert.deepEqual(parseWordDiff(porcelain), [
    { kind: 'file', text: 'n.md' },
    { kind: 'hunk', text: 'Line 1', line: 1 },
    { kind: 'same', text: 'The quick ' },
    { kind: 'del', text: 'brown' },
    { kind: 'add', text: 'red' },
    { kind: 'same', text: ' fox' },
    { kind: 'same', text: '\n' },
    { kind: 'add', text: 'New line.' },
    { kind: 'same', text: '\n' },
  ])
  assert.deepEqual(parseWordDiff(''), [])
})

test('parseWordDiff names a rename by its new name', () => {
  const renamed = 'diff --git old.md new.md\nsimilarity index 69%\nrename from old.md\nrename to new.md\nindex 5ce0b1f..6db308f 100644\n--- old.md\n+++ new.md\n@@ -4 +12 @@\n-a\n+b\n~\n'
  assert.deepEqual(parseWordDiff(renamed), [
    { kind: 'file', text: 'new.md' },
    { kind: 'hunk', text: 'Renamed from old.md' },
    { kind: 'hunk', text: 'Line 12', line: 12 },
    { kind: 'del', text: 'a' },
    { kind: 'add', text: 'b' },
    { kind: 'same', text: '\n' },
  ])
  assert.deepEqual(parseWordDiff('@@ -1,2 +0,0 @@\n-gone\n~\n')[0], { kind: 'hunk', text: 'Line 1', line: 1 })
  // a hunk is named by the line of its first change, not by the context above it
  assert.deepEqual(parseWordDiff('@@ -10,5 +20,5 @@\n one\n~\n two \n~\n three \n-x\n+y\n~\n')[0], { kind: 'hunk', text: 'Line 22', line: 22 })
})

test('parseWordDiff reads several files and never takes a file header for changes', () => {
  const several = 'diff --git a b.md a b.md\nindex 1..2 100644\n--- a b.md\t\n+++ a b.md\t\n@@ -1 +1 @@\n-x\n+y\n~\ndiff --git fig.png fig.png\nindex 3..4 100644\nBinary files fig.png and fig.png differ\ndiff --git c.md c.md\nindex 5..6 100644\n--- c.md\n+++ c.md\n@@ -3 +3 @@\n+z\n~\n'
  assert.deepEqual(parseWordDiff(several), [
    { kind: 'file', text: 'a b.md' },
    { kind: 'hunk', text: 'Line 1', line: 1 },
    { kind: 'del', text: 'x' },
    { kind: 'add', text: 'y' },
    { kind: 'same', text: '\n' },
    { kind: 'file', text: 'fig.png' },
    { kind: 'same', text: 'Binary file changed\n' },
    { kind: 'file', text: 'c.md' },
    { kind: 'hunk', text: 'Line 3', line: 3 },
    { kind: 'add', text: 'z' },
    { kind: 'same', text: '\n' },
  ])
})

test('between: what stands between two anchors now', () => {
  const doc = 'One. A new middle. Three.'
  assert.equal(between(doc, 'One. ', ' Three.'), 'A new middle.')
  assert.equal(between(doc, '', ' Three.'), 'One. A new middle.')
  assert.equal(between(doc, 'One. ', ''), 'A new middle. Three.')
  assert.equal(between(doc, 'Gone. ', ' Three.'), null)
  assert.equal(between(doc, 'One. ', ' Gone.'), null)
  assert.equal(between('a x b a y b', 'a ', ' b', 6), 'y')
})

test('includeArgs: \\include lines only, not commented out, not \\includegraphics or \\includeonly', () => {
  const tex = '\\includeonly{a}\n\\include{chapters/a}\n% \\include{chapters/b}\n  \\include{ c.tex } % note\n\\includegraphics{d}\n\\input{e}\n'
  assert.deepEqual(includeArgs(tex), ['chapters/a', 'c.tex'])
})

test('fitDiff: short files stay whole, long ones share the rest equally, and none is pushed out', () => {
  const file = (name: string, length: number) => `diff --git a/${name} b/${name}\n${'+'.padEnd(length, 'x')}\n`
  const long = file('a.md', 5000), short = file('b.md', 50), longer = file('c.md', 9000)
  const parts = fitDiff(long + short + longer, 2000 + short.length).split(/^(?=diff --git )/m)
  assert.equal(parts.length, 3)
  assert.equal(parts[0], long.slice(0, 1000) + '\n[cut off]\n')
  assert.equal(parts[1], short)
  assert.equal(parts[2], longer.slice(0, 1000) + '\n[cut off]\n')
  assert.equal(fitDiff(long + short, 100000), long + short)
  assert.equal(fitDiff('', 100), '')
})

test('reverseDiff: what going back to the old text would change, deletions still first', () => {
  const parts = parseWordDiff('@@ -1 +1 @@\n one \n-old\n+new\n  two\n+ more\n~\n')
  assert.deepEqual(reverseDiff(parts).map((p) => `${p.kind}:${p.text}`), ['hunk:Line 1', 'same:one ', 'del:new', 'add:old', 'same: two', 'del: more', 'same:\n'])
})

const readBack = (changes: { kind: string; text: string }[], drop: string) => changes.filter((c) => c.kind !== drop).map((c) => c.text).join('')

test('diffWords marks only the words that changed, wherever they are', () => {
  const a = 'The quick brown fox jumps over the lazy dog.', b = 'A quick brown fox leaps over the lazy cat.'
  const changes = diffWords(a, b)
  assert.deepEqual(changes, [
    { kind: 'del', text: 'The' }, { kind: 'add', text: 'A' },
    { kind: 'same', text: ' quick brown fox ' },
    { kind: 'del', text: 'jumps' }, { kind: 'add', text: 'leaps' },
    { kind: 'same', text: ' over the lazy ' },
    { kind: 'del', text: 'dog.' }, { kind: 'add', text: 'cat.' },
  ])
  assert.equal(readBack(changes, 'add'), a)
  assert.equal(readBack(changes, 'del'), b)
})

test('diffWords: a rewritten phrase is one change; a lone insertion or deletion; nothing to do', () => {
  assert.deepEqual(diffWords('see the lazy dog run', 'see a big cat run'), [{ kind: 'same', text: 'see ' }, { kind: 'del', text: 'the lazy dog' }, { kind: 'add', text: 'a big cat' }, { kind: 'same', text: ' run' }])
  assert.deepEqual(diffWords('a b', 'a x b'), [{ kind: 'same', text: 'a ' }, { kind: 'add', text: 'x ' }, { kind: 'same', text: 'b' }])
  assert.deepEqual(diffWords('a x b', 'a b'), [{ kind: 'same', text: 'a ' }, { kind: 'del', text: 'x ' }, { kind: 'same', text: 'b' }])
  assert.deepEqual(diffWords('same', 'same'), [{ kind: 'same', text: 'same' }])
  assert.deepEqual(diffWords('', 'new'), [{ kind: 'add', text: 'new' }])
  assert.deepEqual(diffWords('', ''), [])
})

test('diffWords: texts too long to compare word by word are one deletion and one addition', () => {
  const words = (letter: string) => Array.from({ length: 3000 }, (_, i) => letter + i).join(' ')
  const a = `start ${words('a')} end`, b = `start ${words('b')} end`
  assert.deepEqual(diffWords(a, b), [{ kind: 'same', text: 'start ' }, { kind: 'del', text: words('a') }, { kind: 'add', text: words('b') }, { kind: 'same', text: ' end' }])
})

test('statusWord says a git status code in a word', () => {
  assert.deepEqual(['M', 'MM', 'T', '??', 'A', 'AM', 'D', 'R', 'RM', 'UU', 'AA', 'DU'].map(statusWord),
    ['changed', 'changed', 'changed', 'new', 'new', 'new', 'deleted', 'renamed', 'renamed', 'conflict', 'conflict', 'conflict'])
})

test('texNames: where labels and bib keys are, own commands, macros and environments; commented lines skipped', () => {
  const tex = String.raw`\newcommand{\R}{\mathbb{R}} \renewcommand\norm[1]{\lVert #1 \rVert} \DeclareMathOperator{\argmin}{arg\,min} \def\eps{\varepsilon}
\newenvironment{claim}{}{} \newtheorem{lemma}{Lemma}
\section{A}\label{sec:a} \begin{equation}\label{ eq:1 }\end{equation}
% \label{gone} \newcommand{\gone}{}`
  const bib = '@article{smith2020,\n  author = {Smith, Jane and Doe, J.},\n  title={{Deep} Things},\n year = 2020}\n@Book{ doe:b ,}\n@comment{not}\n@string{x = "y"}'
  const names = texNames([scanTex('a.tex', tex), scanTex('refs.bib', bib)])
  const context = String.raw`\section{A}\label{sec:a} \begin{equation}\label{ eq:1 }\end{equation}`
  assert.deepEqual(names.labels, [
    { name: 'sec:a', file: 'a.tex', line: 3, context },
    { name: 'eq:1', file: 'a.tex', line: 3, context },
  ])
  assert.deepEqual(names.keys, [
    { name: 'smith2020', file: 'refs.bib', line: 1, info: 'Smith, Jane and Doe, J. (2020). Deep Things' },
    { name: 'doe:b', file: 'refs.bib', line: 5, info: '' },
  ])
  assert.deepEqual(names.commands, ['R', 'norm', 'argmin', 'eps'])
  assert.deepEqual(names.macros, { '\\R': '\\mathbb{R}', '\\norm': '\\lVert #1 \\rVert', '\\argmin': '\\operatorname{arg\\,min}', '\\eps': '\\varepsilon' })
  assert.deepEqual(names.envs, ['claim', 'lemma'])
})

test('texOutline: headings in reading order, through \\input and \\include, commented ones skipped', () => {
  const files: Record<string, string> = {
    'thesis/main.tex': String.raw`\chapter{Intro}
\include{chapters/one}
% \section{Hidden}
\section*[short]{A {nested} title}\input{end}`,
    'thesis/chapters/one.tex': String.raw`\section{One}\label{x}
\subsection{Deeper}\input{./chapters/../end}`,
    'thesis/end.tex': String.raw`\section{End}`,
  }
  assert.deepEqual(texOutline('thesis/main.tex', (file) => files[file] ?? null), [
    { file: 'thesis/main.tex', line: 1, level: 1, title: 'Intro', words: 7 },
    { file: 'thesis/chapters/one.tex', line: 1, level: 2, title: 'One', words: 2 },
    { file: 'thesis/chapters/one.tex', line: 2, level: 3, title: 'Deeper', words: 1 },
    // read once: the second \input of it adds nothing
    { file: 'thesis/end.tex', line: 1, level: 2, title: 'End', words: 1 },
    { file: 'thesis/main.tex', line: 4, level: 2, title: 'A {nested} title', words: 3 },
  ])
})

test('warningsIn: overfull boxes and LaTeX warnings, in the file whose parenthesis is open; not undefined references', () => {
  const log = [
    '(./main.tex (/usr/share/texmf/article.cls (size10.clo))',
    '(./chapters/one.tex',
    'Overfull \\hbox (12.5pt too wide) in paragraph at lines 7--9',
    '[]\\T1/cmr/m/n/10 text|',
    "LaTeX Warning: Reference `x' on page 1 undefined on input line 3.",
    ') [1]',
    'Package hyperref Warning: Token not allowed in a PDF string',
    "(hyperref)                removing `math shift' on input line 12.",
    '',
    'Overfull \\hbox (12.5pt too wide) in paragraph at lines 7--9',
    'Overfull \\hbox (12.5pt too wide) in paragraph at lines 7--9',
    ')',
  ].join('\n')
  assert.deepEqual(warningsIn(log), [
    { file: './chapters/one.tex', line: 7, message: 'Overfull line: 12.5pt too wide, the text runs into the margin' },
    { file: './main.tex', line: 12, message: "Token not allowed in a PDF string removing `math shift'" },
    { file: './main.tex', line: 7, message: 'Overfull line: 12.5pt too wide, the text runs into the margin' },
  ])
})

test('scanTex: a comment does not move the lines of what comes after it', () => {
  assert.equal(scanTex('a.tex', '% a long comment about nothing much\n% and another one\n\\section{A}\n\\label{a}').labels[0].line, 4)
})

test('texUses: names in comma lists, options, \\hyperref[], ranges and \\cites; not \\href, macro arguments or across a blank line', () => {
  const tex = String.raw`\label{eq:1} \cref{a, b} \cite[p.~3][x]{k1,k2} \hyperref[sec:a]{some text} \href{http://x}{y} \crefrange{c}{d}{no} \cites[1]{k3}[2]{k4} \includegraphics[width=1cm]{a,b.png} \input{ch/one} \newcommand{\r}[1]{\ref{#1}} \citestyle{plain}`
  assert.deepEqual(texUses(tex).map((use) => `${use.kind} ${use.name}`), ['label eq:1', 'ref a', 'ref b', 'cite k1', 'cite k2', 'ref sec:a', 'ref c', 'ref d', 'cite k3', 'cite k4', 'graphic a,b.png', 'input ch/one'])
  for (const use of texUses(tex)) assert.equal(tex.slice(use.from, use.to), use.name)
  assert.deepEqual(texUses('\\ref{a\n\nb}'), [])
})

test('renameTex: a label or key wherever it is defined or used, and nothing that only looks like it', () => {
  const tex = String.raw`\label{sec:a}\cref{sec:a, sec:ab,sec:a} \hyperref[sec:a]{sec:a} \cite{sec:a} % \ref{sec:a}`
  assert.equal(renameTex(tex, 'label', 'sec:a', 'x'), String.raw`\label{x}\cref{x, sec:ab,x} \hyperref[x]{sec:a} \cite{sec:a} % \ref{x}`)
  assert.equal(renameTex(tex, 'key', 'sec:a', 'x'), tex.replace('\\cite{sec:a}', '\\cite{x}'))
  assert.equal(renameTex('@book{k, title={k}}\n@inbook{k2, crossref = {k}}', 'key', 'k', 'n', true), '@book{n, title={k}}\n@inbook{k2, crossref = {n}}')
  assert.equal(renameTex('\\ref{a}', 'label', 'a', '$&'), '\\ref{$&}')
})

test('countWords: prose and the text in commands; not math, names, options or comments', () => {
  assert.equal(countWords(String.raw`The \emph{very well-known} norm $\|x\|$ costs \$5 and \$6, see~\cite[p. 3]{smith} or \hyperref[sec:a]{that part}. % not this
\begin{equation} a = b \end{equation} Don't stop.`), 14)
})

test('texNames: the files of the document, what is used, and which named files exist', () => {
  const names = texNames([
    scanTex('t/main.tex', '\\graphicspath{{figs/}{img/}}\\input{ch/one}\\ref{a}\\addbibresource{refs}'),
    scanTex('t/ch/one.tex', '\\label{a}\\cite{k}'),
    scanTex('slides.tex', '\\label{a}'),
  ], 't/main.tex', ['t/main.tex', 't/ch/one.tex', 't/figs/Plot.v2.PDF', 'slides.tex'])
  assert.deepEqual([names.document, names.refs, names.cites, names.graphicsPaths], [['t/main.tex', 't/ch/one.tex'], ['a'], ['k'], ['figs/', 'img/']])
  const there = (kind: 'input' | 'graphic', name: string) => fileExists({ kind, name }, names)
  assert.deepEqual([there('input', './ch/one.tex'), there('input', 'ch/two'), there('graphic', 'Plot.v2'), there('graphic', 'plot'), there('graphic', '../../x'), there('graphic', 'example-image'), there('input', 'fig.pgf'), there('graphic', '"Plot.v2".pdf'), there('graphic', 'a.mps')], [true, false, true, false, true, true, true, true, true])
})

test('tidyBib: one field a line under a free key; anything but an entry is refused', () => {
  assert.deepEqual(tidyBib(' @article{Smith_2020, title={A, B = C}, volume=3, DOI={10.1/x} }\n', ['Smith_2020']), { key: 'Smith_2020-2', text: '@article{Smith_2020-2,\n  title={A, B = C},\n  volume=3,\n  DOI={10.1/x}\n}\n' })
  assert.equal(tidyBib('<html>not found</html>', []), null)
})

test('tidyBib: what the registry sends cannot run commands or bring other entries along', () => {
  const title = (value: string) => /title=\{(.*)\}\n/.exec(tidyBib(`@article{k, title={${value}}}`, [])?.text ?? '')?.[1]
  assert.equal(title(String.raw`M{\"u}ller \& {\O}rsted: \textit{E. coli} and $\alpha^2$`), String.raw`M{\"u}ller \& {\O}rsted: \textit{E. coli} and $\alpha^2$`)
  assert.equal(title(String.raw`\input{/etc/passwd} \\write18{x} ^^5cinput{x}`), String.raw`input{/etc/passwd} \\write18{x} ^5cinput{x}`)
  // halves that make a command only once the backslash between them is gone, however often that happens
  assert.equal(title(String.raw`\i\nput{/etc/passwd} \o\penout \i\i\nput{x}`), String.raw`input{/etc/passwd} openout iinput{x}`)
  for (const entry of [
    '@article{a, title={x}}\n@preamble{"\\input{x}"}',
    '@preamble{a, "x"}',
    '@article{a, title={x}}}',
    '@article{a, title="\\" # "input{x}"}',
    '@article{a, title={\\} # {input}}',
    '@article{a, title=x @string{y = "z"}, volume=1}',
    '@article{a, @preamble{"\\input{x}"}, volume=1}',
    '@article{a, title=x # y}',
    '@article{a, title={x} % {\n, b={c}}',
    '@article{a, title="x}',
    '@article{a, title={x}',
    '@article{a, }',
  ]) assert.equal(tidyBib(entry, []), null, entry)
})

test('findIn: case, whole words, regular expressions, and what each match becomes', () => {
  const found = (query: Parameters<typeof findIn>[1]) => findIn('Über den Uber.\nüber $1 (x)', query).map((m) => `${m.line}:${m.text}>${m.becomes}`)
  assert.deepEqual(found({ find: 'über', replace: '$1' }), ['1:Über>$1', '2:über>$1'])
  assert.deepEqual(found({ find: 'ber', word: true }), [])
  assert.deepEqual(found({ find: 'über', matchCase: true }), ['2:über>'])
  assert.deepEqual(found({ find: '(\\w)ber', regexp: true, replace: '$1-$&-$$-$2' }), ['1:Uber>U-Uber-$-'])
  assert.deepEqual(found({ find: '(x)' }), ['2:(x)>'])
  assert.deepEqual(found({ find: 'q*', regexp: true }), [])
  assert.throws(() => found({ find: '(', regexp: true }))
  assert.deepEqual(findIn('a b c\nd', { find: 'b' })[0].before + '|' + findIn('a b c\nd', { find: 'b' })[0].after, 'a | c')
})

test('stripComments: comments go, code, links and escaped percent signs stay', () => {
  assert.equal(stripComments(String.raw`a % secret
  % a whole line
b%
50\% \\% after a line break
\url{x%20y} \verb|%| c
\begin{verbatim}
% shown
\end{verbatim}
\begin{comment}
hidden
\end{comment}
%`), String.raw`a %
b%
50\% \\%
\url{x%20y} \verb|%| c
\begin{verbatim}
% shown
\end{verbatim}
`)
})
