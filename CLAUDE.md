# Changed References — a VS Code extension

Standing context for anyone (human or AI) working in this folder. This file states the
requirement and what the extension should be. Update it whenever a decision is made, with the
reason, in the same session.

## Status (2026-12-02)

Version 0.3.1 is built (TypeScript, `src/`, compiled to `out/` with `npm run compile`). It has
been run inside Cursor (cursorpyright) on a small FastAPI-style sample repo, and every expected
line was marked with nothing extra, at every depth. It has also been run on a large Python
backend (about 130 changed files). The code is on GitHub (see "Published" below).

- `src/diff.ts`: reads `git diff -U0` into changed line numbers (step 1)
- `src/git.ts`: runs Git: the diff, untracked files, the old version of a file, name search
- `src/definitions.ts`: changed lines → changed definitions, old version included (step 2)
- `src/references.ts`: users of each definition at every depth, minus lines that changed
  themselves (steps 3–4)
- `src/draw.ts`: decorations, hover, "Open diff" link (step 5)
- `src/panel.ts`: the side panel in the Source Control sidebar
- `src/chooseColor.ts`: the "Choose Colour" command
- `src/extension.ts`: wiring, refresh on save / Git state change, what is reused between runs,
  status bar count (step 6)
- `src/savedWork.ts`: saves what runs worked out to disk and loads it at start-up

Try it: open this folder in VS Code or Cursor and press F5 (runs `.vscode/launch.json`), then
open a Git repo with uncommitted changes in the new window. Or install the package:
`npm run package`, then `cursor --install-extension changed-references-0.3.1.vsix --force`.
Logs: Output panel → "Changed References".

## The problem

When you review your uncommitted changes in VS Code (or Cursor), the diff view colours only the
lines whose own text changed: green for added, red for removed. Everything else looks untouched.

But a line can stay exactly the same and still behave differently, because something it uses was
changed in another file. For example, an endpoint calls a function, or takes a request schema,
that was rewritten elsewhere on the branch. The line in the endpoint reads the same, so the diff
shows it plain, and the reviewer has no hint that it is now affected.

The kind of case that started this: in a FastAPI backend, `routes.py` takes
`request: OrderRequest`, a schema from `schemas.py`. The schema changed on the branch, but that
line in `routes.py` did not, so nothing in the `routes.py` diff says so.

## What we want

**A third colour in the editor, including inside the diff view**, on every line that did not
change itself but uses a function, class, constant or schema that did change on this branch.

- The changed lines keep their usual green and red. The new colour (violet by default) marks
  the affected-but-unchanged lines.
- Hovering a marked line shows what changed and where, e.g. "Uses `OrderRequest`, changed on
  this branch in `schemas.py`", with a link that opens that file's diff.
- Ticks in the scrollbar (the overview ruler), beside the existing red and green ones.
- A mark in the margin (gutter) on the same lines.
- Works on the right-hand (current) side of a diff. A file with changes of its own is marked only
  there; a file without changes (no diff to open) is marked in a normal editor tab.
- Works in VS Code and in Cursor (Cursor runs VS Code extensions).
- Runs entirely on the user's machine: no AI calls, no cloud, no telemetry.

## Why an extension and not Git or GitHub

- **Git** (open source, GPL v2) compares text only. It sees each line as added, removed or
  unchanged and knows nothing about functions or who calls them. The green and red are drawn by
  the editor from that text comparison, so a fourth kind of line in Git would not be shown
  anyway. Teaching Git to read every language goes against its design.
- **GitHub** (the website) is closed source, so it cannot be changed from outside.
- **VS Code** (open source, MIT) lets extensions draw on any editor, including the sides of a diff:
  GitLens's grey "You, 5 days ago • Uncommitted changes" note inside a diff is exactly this kind of
  drawing. So an extension is the right place.

## What already exists (researched 2026-12-02)

Nothing found does exactly this — mark unchanged call sites in the editor because what they use
changed. The closest:

- **CallSight** (VS Code, supports Python): a call-flow diagram; can compare commits or uncommitted
  work and show only changed functions; an "impact radius" mode highlights what a function affects.
  A diagram, not marks in the diff. https://marketplace.visualstudio.com/items?itemName=devricky.callsight
- **Internal Breaking-Change Detector** (VS Code, TypeScript only): lists in-repo call sites a
  package API change breaks. https://github.com/bobrowsse-tech/breaking-change-detector
- **pr-lens**: a pull request as a map of callers and changed functions, built on the editor's
  call-hierarchy lookup. https://github.com/ungarscool1/pr-lens/pull/11
- **Pull-request reports of affected callers**: ImpactGraph (https://github.com/dhhhhruv/ImpactGraph,
  name-based, approximate), mr-impact (https://github.com/Kevinbarrero/mr-impact, Go only), N3MO
  (paid), Revset (https://revset.dev/), code-review-graph (for AI reviewers).
- **Research**: "Enhanced code reviews using pull request based change impact analysis" (2024),
  https://link.springer.com/article/10.1007/s10664-024-10600-2 — changed functions, then their
  callers up to three steps away.
- **SemanticDiff** (https://semanticdiff.com/vscode): a code-aware diff (moves, renames), but it
  still marks only the files that changed.

None of these were installed or tested; the notes come from their pages.

A second search the same day found more tools that list the callers of changed code (often
called "blast radius"). None of their pages says it marks the unchanged line inside the editor or
the diff:

- **Impact Tree** (VS Code, MIT): compares the branch or uncommitted work against a base and
  lists callers in a tree panel, found through the editor's language support (Pyright for
  Python). Red for "callers not updated", amber for "check by hand". Closest in logic. Sends
  anonymous usage events when the editor's telemetry setting allows it.
  https://marketplace.visualstudio.com/items?itemName=SalahMo24.impact-tree
- **CodeLayers** (VS Code/Cursor): its own parser (tree-sitter) works out what each save affects,
  shown in a sidebar and as per-file gutter colours. The author's post claims marks on affected
  lines (not checked). https://marketplace.visualstudio.com/items?itemName=CodeLayers.codelayers
- **Change Impact Analyzer** (Python): Git plus pylsp callers in a popup; needs an OpenAI key.
  https://github.com/theaniqusman/change-impact-analyzer
- **Focus** (Python, JS/TS): follows who imports the changed symbols from the Git diff, and shows
  a separate panel. https://github.com/j0viane/focus
- spai, ArchSetu and Graph-It-Live give per-symbol caller views or graphs, not driven by the diff.

Worth installing Impact Tree and CodeLayers briefly to confirm neither marks call-site lines.

## How it should work

1. **Find what changed.** Ask Git for the changed line ranges per file (`git diff HEAD` with zero
   context lines, plus untracked files), the same set the Source Control panel shows.
2. **Map changed lines to definitions.** Ask the editor's language support for each changed file's
   symbols (`vscode.executeDocumentSymbolProvider`). A function, class, method or constant whose
   range contains a changed line counts as changed. A deleted definition counts too (read it from
   the old version of the file).
3. **Find who uses each one.** Ask the editor for its references
   (`vscode.executeReferenceProvider`, the same lookup as "Find All References").
4. **Drop lines that changed themselves.** A reference on a line that is already green stays green.
5. **Draw.** A `TextEditorDecorationType` with a coloured background, gutter icon and overview-ruler
   colour on every remaining reference line, in every visible editor whose file is affected
   (`window.visibleTextEditors` includes the right-hand side of a diff). A hover provider gives
   the note and the link.
6. **Keep it fresh.** Recompute when a file is saved or the Git state changes (the built-in Git
   extension's API emits repository state changes); show progress while it runs.

## Decisions so far

- **Published under publisher `rafayethrafi`** (decided 2026-12-02): on the Visual Studio
  Marketplace (VS Code) and Open VSX (Cursor and other VS Code-based editors). The code lives in
  the public repo https://github.com/RafayethRafi/changed-references. No licence, as the user
  chose, so the code is all rights reserved (`"license": "UNLICENSED"`, packaged with
  `--skip-license`). The user pushes the code themselves. Publish with `npm run package`, then
  `npm run publish:vscode` and `npm run publish:openvsx`. Icon: `images/icon.png`, 128×128, made
  from the user's own logo (`images/Curved Arrow Code List Icon.png`, 1254×1254) with its white
  corners made transparent so it sits cleanly on dark backgrounds; the original is left out of
  the package (`.vscodeignore`). README.md is the store page and uses a neutral example.
- **Python first.** The motivating codebase is Python. The steps above are language-neutral, so
  other languages work wherever the editor's language support answers the same lookups.
- **Every level, as deep as it goes** (decided 2026-12-02, replacing "direct users only"; the
  user asked for it). Each marked line sits inside some definition (a function, a class field,
  a module-level variable); that definition counts as affected and its users are looked up too,
  level by level, until nothing new turns up. There is no depth cap: each definition is looked up
  once, so it always ends. Lines are found breadth first, so each gets its shortest chain. A line
  that changed itself is not followed further, because its definition already counts as changed.
- **Direct and deeper lines look different.** Lines one step away get the full colour and a
  filled gutter dot; lines two or more steps away get half the background strength, a hollow dot
  and a fainter scrollbar tick. The hover shows the whole chain (e.g. `route` → `chat` →
  `OrderRequest`) with links to the definition used and to the original change.
- **Marks appear while the run goes on** when nothing is drawn yet (the first run). Later runs
  keep the previous marks until they finish, so marks don't vanish and come back on every save.
  The status bar shows "direct + deeper" counts, and a spinner while running.
- **Background strength 0.3** by default (raised from 0.15 on 2026-12-02: the user found it too
  faint); lines further down a chain get two thirds of it (was half).
- **Violet `#A78BFA`** is the default colour (changed from amber on 2026-12-02: the user didn't
  like amber). Violet stands apart from the diff's green and red, Git's blue "modified" bar and
  yellow warnings, and is calm as a faint tint on dark themes. The user picks the colour in
  Settings (a dropdown: Violet, Cyan, Pink, Teal, Amber, Custom + a hex code) or with the command
  "Changed References: Choose Colour".
- **The comparison base is HEAD** (uncommitted work) to start with; comparing against another
  branch (e.g. `dev`) is a later option.
- **Shallow classes** (decided 2026-12-02, the user agreed): a class that changed only in some of
  its fields, or lost a method, has its direct users marked, but only users of the changed fields
  are followed deeper. Why: on a large backend, a change to the `Settings` class made every
  one of the 781 uses of `settings` affected, and everything that called those, which buried the
  real impact. A class whose own header changed (decorators, name, base classes) or whose
  constructor changed is still followed fully. A changed line in a class body that belongs to no
  member (a comment, blank line or docstring) counts the class as shallow: in `Settings`, three
  added comment lines had made the whole class count, which brought `settings` back.
- **A side panel** (decided 2026-12-02): "Changed References" in the Source Control sidebar lists
  every marked file, each expanding to its lines (filled dot = direct, hollow = deeper) with the
  first chain as a note; clicking opens the line (in the diff if the file has changes). The
  section shows a count badge and has a Refresh button.

Made while building 0.1.0:

- **Which definitions count as changed** for a changed line: the innermost function, method or
  class around it; a class field counts together with its class (so a schema field change marks
  users of the schema, the motivating case); a constructor counts with its class; functions
  enclosing a changed function count too; a module-level constant counts on its own. A change
  inside a method marks users of that method only, not every user of its class, to avoid noise.
- **Removed lines are read from the old version.** The base version is written to the
  extension's private storage folder so the language support can list its symbols. A definition
  touched by removed lines that still exists counts as changed. One that is gone makes its
  nearest surviving parent changed (a class that lost a method). A removed top-level definition
  has no references to look up any more, so its users are found by whole-word name search
  (`git grep`) in files of the same language, and the hover says "matched by name".
  Tested: no Problems-panel entries come from those private copies.
- **Each name match is checked with the editor** (since 2026-12-02; before, a deleted file's
  `logger = ...` matched 907 unrelated `logger` lines). "Go to Definition" at the match: if it
  leads to a definition that exists (that file's own `logger`), the match is dropped; if it leads
  only to an import, it is kept. If it leads nowhere, the editor's hover text decides: a real name
  gets a description (e.g. "(import) legacy_helper: Any"), a word in a comment gets none. Our
  own hover is switched off during that check. Document highlights could not be used: Cursor
  highlights plain matching words, comments included; references could not be used either:
  Pyright gives none for a name whose import is broken.
- **Brand-new definitions are not looked up** (whole definition added, didn't exist before),
  and untracked files are not looked up at all. Anything that uses a brand-new name must have been
  edited itself, so it is already green. This saves the slowest step.
- **Import lines are marked** (for now), since "Find All References" returns them.
- **The definition's own name line is not marked.**
- **Refreshing reuses earlier work** (since 2026-12-02; a full run on a large backend took
  11 minutes, too long for every save). On save or a Git state change, a run happens only if the
  diff or the untracked file list differs from last time. Files whose part of the diff changed
  since the previous run are the "changed files". A lookup is reused unless the definition's file
  changed, a file it found a use in changed, or a changed file now contains the name as a word (a
  possible new use). Step 2's answer per file is reused while its part of the diff is the same.
  Everything is forgotten when HEAD moves or on "Refresh" (command, status bar, panel button).
  Requests that arrive during a run are merged into one more run afterwards. No timers or debounce.
  Each lookup also remembers, per use, the definitions that line sits in, so a reused lookup needs
  nothing from the language support. An untracked file counts as changed when its size or
  modification time changes.
- **Marks only in the diff for changed files** (0.3.1, 2026-12-03; the user asked for it): a
  file with changes of its own shows marks, hover and ticks only on the current side of its diff,
  like the diff's green and red, and stays plain when opened as a normal tab (e.g. from the
  Explorer). A file without changes has no diff, so it is still marked in a normal tab (the user
  chose this over opening it as a same-on-both-sides diff, or not marking it at all). A diff's
  current side is an ordinary `file:` editor, so it is told apart by the tab showing in its group
  (`TabInputTextDiff`). The hover can't tell which editor it is in, so for a changed file it shows
  while that file is open as a diff anywhere.
- **Work is saved to disk** (since 0.3.0, 2026-12-02; the user found every window reload took
  minutes). After each run, step 2's answers, the lookups and each file's diff text go to
  `saved-work.json` in the extension's per-workspace storage, and are loaded at start-up under the
  same rules as within a session. A reload with nothing changed took 7 s instead of about 2 min on
  a large backend, with identical marks. "Refresh" still starts from nothing.
- **Start-up no longer runs twice**: the Git extension reports the repositories it already had
  when it starts; that used to count as a new repository and force a second full run.
- **Language support still starting.** A file that gives no symbols before its language support
  has answered for any file is "not answered", and nothing about it is remembered. If that
  support answers later in the same run, the run is repeated at once (all else reused). If no
  language support has answered at all yet, the next Git change, tab switch or save runs again.
  Once a language has answered, "no symbols" for another of its files is taken as final. An
  empty reference result is not remembered until some lookup in the run has found something.
  (Waiting for the file's problems to be published was tried: Cursor's Python support publishes
  nothing for clean files opened in the background, so that signal never came.)
- **The gutter dot is an SVG file** written to the extension's storage folder (not an inline
  data link), the most dependable way to give the editor an icon.
- **Settings:** `changedReferences.enabled`, `changedReferences.color` (a preset name or
  `custom`, default `violet`), `changedReferences.customColor` (hex, used with `custom`),
  `changedReferences.backgroundOpacity` (default 0.3; deeper lines get two thirds). Commands: Refresh,
  Turn Marks On or Off, Choose Colour. Clicking the status bar count refreshes.
- **"Open diff"** opens HEAD ↔ working tree for the file the definition lives in, at its line.

## Known limits

- Python code that reaches a name indirectly (a name built from a string, `getattr`, a dict of
  functions) cannot be found by the editor's lookup, so those lines are missed.
- It needs the language support to be installed and finished indexing (e.g. Pylance in VS Code).
- A large branch means many reference lookups; it should run in the background and not block typing.
  Following every level multiplies them. On a large backend (about 130 changed files) a full run
  takes about 2 minutes (11 before the name check and shallow classes); later runs and reloads
  reuse what they can and take seconds.
- To find the definition a line sits in, the extension opens that file in the background (not in
  a tab). Python support may then report problems for it in the Problems panel while it stays open.
- The left-hand (old) side of a diff is not marked; only the current code matters.
- Marks are computed from saved files (Git reads the disk); unsaved edits are seen after saving.
- Name search for removed definitions can still match a different thing with the same name when
  the editor can't tell where that name leads.

## Open questions

- Should a changed definition's **name** line count as changed when only its body changed? (It
  should still mark its users either way.)
- Should a line that **imports** a changed name be marked, or only lines that use it?

## Working rules

- Plain names, no `_`-prefixed "private" names; no functions defined inside functions.
- No limits, timeouts or retries added without asking.
- Verify with inline commands, not check scripts left behind.
- Nothing is committed until the user has reviewed it.
- Explain to the user in plain language, step by step; answer the literal question first.
