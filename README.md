# Redline

A local editor for writing Markdown, LaTeX and Jupyter notebooks with Claude. Comment on a passage, get an answer and proposed edits as inline diffs, then accept, change or reject them.

![Selecting a LaTeX paragraph, asking Claude to shorten it, and accepting its edit, shown as a diff next to the PDF](docs/images/thread.gif)

**Notebooks.** Cells, outputs and math as in Jupyter. Claude edits code cells; only you run them.

![A Jupyter notebook with a thread proposing a code change](docs/images/notebook.png)

**Markdown.** Live preview with LaTeX math. Claude reads the rest of the project to answer.

![A Markdown file with its rendered preview and a thread](docs/images/markdown.png)

**Git.** *Land* commits and pushes with a message Claude drafts from your changes.

![The Land dialog with an AI-drafted commit message](docs/images/land.png)

**Commands.** ⌘K or ⌘P (Ctrl+K, Ctrl+P) opens a menu of everything Redline can do, with the shortcuts, and of the project's files.

**Handing in.** *Check before handing in* lists undefined references, missing files, unmentioned figures, thin .bib entries, leftover to-dos, overfull lines and slips in the wording. *Export for arXiv or a journal* makes a zip of only the files the document uses, its .tex files without comments. *PDF of what changed since a commit* marks additions and deletions.

**Zotero.** `\cite{` also completes from your Zotero library. Picking an entry copies it into the project's .bib file.

## Install

```bash
npm install && npm run build && npm link
redline path/to/folder        # --port 4747, --no-open
```

On a Mac, `npm run app` builds Redline.app into /Applications as well: it asks for a folder, reopens the last one and needs nothing started by hand. The app carries its own copy of Redline, so run `npm run app` again after an update. Building it needs Xcode's command line tools.

Needs Node 24+ and the `claude` CLI signed in (`claude auth login`). For LaTeX: `latexmk` and `synctex`, and `latexdiff` for the PDF of what changed. To run notebook cells: `pip install jupyter-server ipykernel`. To cite from Zotero: Zotero 7 or later running, with *Allow other applications on this computer to communicate with Zotero* turned on in its Settings → Advanced.

Claude only gets read-only tools; it never writes files itself. Threads are kept in `.redline/` inside your project, which is excluded from git.

## Development

`npm test` runs the tests. `REDLINE_CLAUDE=$PWD/test/fakeclaude.mjs redline <folder>` uses a stand-in instead of Claude. `docs/screenshots/run.sh <scratch folder>` opens the demo project behind these screenshots, with Claude's answers replayed from `docs/screenshots/cache/`.

## License

MIT
