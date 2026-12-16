# Redline

A local editor for writing Markdown and LaTeX with an AI. You comment on a passage, the AI answers in a thread and proposes edits as inline diffs, and you accept, change, reject or reply.

```bash
npm install && npm run build && npm link
redline path/to/folder        # --port 4747, --no-open
```

Needs Node 24+, the `claude` CLI signed in (`claude auth login`), and for LaTeX `latexmk` and `synctex`.

## How it works

- **Threads.** A comment on a selection or a file starts a headless `claude -p` run with read-only tools (read, search, web). The run loads no Claude settings, neither yours nor the project's, so no hooks, plugins or MCP servers, and it cannot read dot-files such as `.env` or `.git`. On a LaTeX file it can also read the build, the PDF and the log, and is told the build's errors and the PDF page of its passage. Threads on one file share one Claude session; different files run in parallel, three at most. Each thread reads as a chat: the AI's steps appear as it works and stay with its answer. Enter sends, Shift+Enter breaks the line, Enter in an empty reply box resolves the thread. *Stop* ends a turn that is running or waiting; *Retry* sends again one that failed, was stopped or was cut off when Redline quit.
- **The list of threads.** Only the thread you picked shows its whole conversation; the others show their passage, their last message and what waits in them. A thread resolves itself when its last waiting edit is accepted or rejected, and opens again when an edit comes back; it stays in the list until you pick another. *This file* lists only the open file's threads. Above the list, one click accepts every waiting edit or resolves every thread shown, and with *Show resolved* on, another deletes the resolved ones.
- **Edits.** The AI never writes files. It returns `{file, old, new}` edits and the server applies them: on Accept, or at once in "AI edits directly" mode, where each edit keeps a Revert. *Change* accepts an edit and selects what it changed in the editor, to be reworded there. When you reword an applied edit, later turns show the AI its wording beside yours, so it learns how you write. An edit whose `old` text no longer matches is marked out of date. Before LaTeX edits are shown, the document is test-built with them in a scratch folder beside the build, never in the project. That build uses the precompiled preamble where the edits leave the preamble alone, and only the edited chapters where the root `\include`s them. If it fails, the AI gets one chance to mend its edits, and edits that still fail carry a warning and are not applied at once. While you approve edits by hand, the AI is told to leave out any marker for AI-written text (such as `\aidraft{}`) that the project's rules ask for.
- **Review recent changes.** The AI is shown the open file's diff against the last commit, new files included, and opens one thread per point on what changed. It needs git.
- **Preview.** `.tex`: `latexmk` reruns after each change into `~/.redline/build/`, never into the project. The preamble is compiled once into a TeX format (`mylatexformat`) and reused until it or a file it loads changes; if a build with a new format fails where a plain build works, the format is dropped. A setting turns this off. If the root `\include`s its chapters, "PDF: chapter only" in the file bar builds just the chapter opened last, each chapter in a build folder of its own, with `pdflatex` alone and without printing a biblatex bibliography: page numbers, references and citations come from the last whole build, which runs once when Redline starts. This needs the precompiled preamble. Two arrows on the border between editor and PDF jump each way: → shows the cursor's line in the PDF (Cmd+J), ← opens the source of what the PDF shows. A double-click in the PDF jumps to the source of that spot. `.md`: rendered HTML.
- **Git.** *Land* commits the ticked files with an AI-drafted message you can edit, and pushes; if the project is a submodule it also commits and pushes the pointer in the parent (a setting). *Pull* merges; the AI resolves conflicts and asks one question when it cannot tell what to keep. Nothing is committed without Land.
- **Storage.** Threads live in `.redline/state.json` in the project, excluded from git through `.git/info/exclude`.
- **Panes.** Drag the border between two panes to resize them (arrow keys work too, a double-click resets); the three icons in the top bar hide the file tree, the preview and the threads. The PDF refits its pane. Cmd+F finds (and replaces) in the open file, in a bar above it that counts the matches and jumps to the first as you type. Cmd+P finds a file by name, Cmd+B hides the tree, Cmd+Alt+M comments on the selection. Sizes and closed folders are kept in the browser. The theme follows the system's light or dark mode; Settings can force one.

## Layout

`server/` runs on Node without a build step: `text.ts` (locating and replacing text, conflict blocks, word diffs; tested), `claude.ts` (runner and queue), `store.ts` (project state), `threads.ts`, `latex.ts`, `git.ts`, `main.ts` (HTTP). `client/` is Preact, CodeMirror 6 and pdf.js, bundled by `build.js`.

`npm test` runs the text tests. `REDLINE_CLAUDE=$PWD/test/fakeclaude.mjs redline <folder>` swaps the CLI for a stand-in that answers without using Claude.
