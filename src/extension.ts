// Entry point: wires the steps together and recomputes when files are saved or Git state changes.

import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { chooseColor } from './chooseColor';
import { findChangedDefinitions } from './definitions';
import {
  clearAll,
  countMarkedLines,
  createDecorationTypes,
  disposeDecorationTypes,
  drawAll,
  hoverProvider,
  openDiff,
} from './draw';
import { FileChange, findRepositoryRoot, readRepositoryChanges } from './git';
import { GitExtension, GitRepository } from './gitApi';
import { createPanel, panel } from './panel';
import { ChangedFiles, findAffectedLines, Marks } from './references';
import { loadWork, saveWork } from './savedWork';
import { state } from './state';

export interface ChangedReferencesApi {
  // The current marks, for other extensions (and for testing).
  getMarks(): Marks;
  // Whether a run is going on now.
  isRunning(): boolean;
}

export async function activate(context: vscode.ExtensionContext): Promise<ChangedReferencesApi> {
  state.output = vscode.window.createOutputChannel('Changed References');
  state.oldVersionsFolder = path.join(context.globalStorageUri.fsPath, 'old-versions');
  await fs.rm(state.oldVersionsFolder, { recursive: true, force: true });
  state.iconsFolder = path.join(context.globalStorageUri.fsPath, 'icons');
  await fs.mkdir(state.iconsFolder, { recursive: true });
  // Per workspace when there is one, so two projects don't overwrite each other's saved work.
  const workFolder = (context.storageUri ?? context.globalStorageUri).fsPath;
  await fs.mkdir(workFolder, { recursive: true });
  state.savedWorkFile = path.join(workFolder, 'saved-work.json');
  if (await loadWork(state.savedWorkFile)) {
    state.output.appendLine('Loaded the work saved by the previous session; only what changed since is looked up.');
  }

  state.decorationTypes = createDecorationTypes();
  state.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  state.statusItem.command = 'changedReferences.refresh';
  state.panel = panel;

  context.subscriptions.push(
    state.output,
    state.statusItem,
    { dispose: disposeDecorationTypes },
    { dispose: disposeRepositoryListeners },
    ...createPanel(),
    vscode.languages.registerHoverProvider({ scheme: 'file' }, hoverProvider),
    vscode.commands.registerCommand('changedReferences.refresh', refreshCommand),
    vscode.commands.registerCommand('changedReferences.toggle', toggleCommand),
    vscode.commands.registerCommand('changedReferences.chooseColor', chooseColor),
    vscode.commands.registerCommand('changedReferences.openDiff', openDiff),
    vscode.workspace.onDidSaveTextDocument(handleSave),
    vscode.window.onDidChangeVisibleTextEditors(drawAll),
    // Switching a group between a file's normal tab and its diff decides whether marks show.
    vscode.window.tabGroups.onDidChangeTabs(drawAll),
    vscode.window.tabGroups.onDidChangeTabGroups(drawAll),
    vscode.workspace.onDidChangeConfiguration(handleConfigurationChange),
    vscode.workspace.onDidChangeWorkspaceFolders(handleWorkspaceFoldersChange),
    vscode.window.onDidChangeActiveTextEditor(handleActiveEditorChange),
  );

  await connectGitExtension(context);
  requestRefresh(false);
  return { getMarks, isRunning };
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}

function getMarks(): Marks {
  return state.marks;
}

function isRunning(): boolean {
  return state.running;
}

function isEnabled(): boolean {
  return vscode.workspace.getConfiguration('changedReferences').get<boolean>('enabled', true);
}

function disposeRepositoryListeners(): void {
  for (const listener of state.repositoryListeners.values()) {
    listener.dispose();
  }
  state.repositoryListeners.clear();
}

// ---- Git extension: repositories and their state changes ----

async function connectGitExtension(context: vscode.ExtensionContext): Promise<void> {
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) {
    state.output.appendLine('The built-in Git extension is not available; using workspace folders instead.');
    return;
  }
  try {
    const exports = extension.isActive ? extension.exports : await extension.activate();
    if (!exports.enabled) {
      state.output.appendLine('The built-in Git extension is turned off; using workspace folders instead.');
      return;
    }
    state.gitApi = exports.getAPI(1);
  } catch (error) {
    state.output.appendLine(`Could not use the Git extension (${String(error)}); using workspace folders instead.`);
    return;
  }
  for (const repository of state.gitApi.repositories) {
    watchRepository(repository);
  }
  context.subscriptions.push(
    state.gitApi.onDidOpenRepository(handleRepositoryOpened),
    state.gitApi.onDidCloseRepository(handleRepositoryClosed),
  );
}

function watchRepository(repository: GitRepository): void {
  const root = repository.rootUri.fsPath;
  if (!state.repositoryListeners.has(root)) {
    state.repositoryListeners.set(root, repository.state.onDidChange(handleGitStateChange));
  }
}

// The Git extension also reports repositories it already listed at start-up; those need nothing.
// A new one gets a normal run: its files show up as changed, so only what they affect is redone.
function handleRepositoryOpened(repository: GitRepository): void {
  if (state.repositoryListeners.has(repository.rootUri.fsPath)) {
    return;
  }
  watchRepository(repository);
  requestRefresh(false);
}

function handleRepositoryClosed(repository: GitRepository): void {
  const root = repository.rootUri.fsPath;
  state.repositoryListeners.get(root)?.dispose();
  state.repositoryListeners.delete(root);
  requestRefresh(false);
}

async function findRoots(): Promise<string[]> {
  const roots = new Set<string>();
  if (state.gitApi) {
    for (const repository of state.gitApi.repositories) {
      roots.add(repository.rootUri.fsPath);
    }
    return [...roots];
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== 'file') {
      continue;
    }
    const root = await findRepositoryRoot(folder.uri.fsPath);
    if (root) {
      roots.add(root);
    }
  }
  return [...roots];
}

// ---- Events ----

function handleSave(): void {
  // Reuses earlier lookups: only what the saved file can affect is looked up again.
  requestRefresh(false);
}

function handleGitStateChange(): void {
  // The Git extension fires this often; the run is skipped when the diff is the same as last time
  // (unless files are still waiting for the language support to start).
  requestRefresh(false);
}

function handleActiveEditorChange(): void {
  if (state.waitingFiles.size > 0) {
    requestRefresh(false);
  }
}

function handleWorkspaceFoldersChange(): void {
  requestRefresh(true);
}

function handleConfigurationChange(event: vscode.ConfigurationChangeEvent): void {
  if (!event.affectsConfiguration('changedReferences')) {
    return;
  }
  clearAll();
  disposeDecorationTypes();
  state.decorationTypes = createDecorationTypes();
  if (event.affectsConfiguration('changedReferences.enabled')) {
    state.lastSignature = '';
    requestRefresh(true);
    return;
  }
  if (isEnabled()) {
    drawAll();
  }
}

// Forgets everything kept from earlier runs and looks everything up again.
function refreshCommand(): void {
  requestRefresh(true);
}

async function toggleCommand(): Promise<void> {
  await vscode.workspace
    .getConfiguration('changedReferences')
    .update('enabled', !isEnabled(), vscode.ConfigurationTarget.Global);
}

// ---- Running the steps ----

// forced: forget what earlier runs found and look everything up again, even if the diff is the same.
function requestRefresh(forced: boolean): void {
  if (state.running) {
    state.pending = true;
    state.pendingForced = state.pendingForced || forced;
    return;
  }
  state.currentForced = forced;
  void runUntilSettled();
}

async function runUntilSettled(): Promise<void> {
  state.running = true;
  try {
    let again = true;
    while (again) {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'Changed References' },
        computeWithProgress,
      );
      again = state.pending;
      state.currentForced = state.pendingForced;
      state.pending = false;
      state.pendingForced = false;
    }
  } finally {
    state.running = false;
  }
}

async function computeWithProgress(progress: vscode.Progress<{ message?: string }>): Promise<void> {
  try {
    await compute(progress);
  } catch (error) {
    state.output.appendLine(`Failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    state.statusItem.text = '$(warning) Changed References';
    state.statusItem.tooltip = 'Changed References failed; see the "Changed References" output.';
    state.statusItem.show();
  }
}

async function compute(progress: vscode.Progress<{ message?: string }>): Promise<void> {
  if (!isEnabled()) {
    state.marks = new Map();
    state.lastSignature = '';
    clearAll();
    state.panel.refresh();
    state.statusItem.hide();
    return;
  }

  progress.report({ message: 'reading Git changes' });
  const roots = await findRoots();
  const files: FileChange[] = [];
  const signatures: string[] = [];
  const headsText: string[] = [];
  for (const root of roots) {
    try {
      const changes = await readRepositoryChanges(root);
      files.push(...changes.files);
      signatures.push(changes.signature);
      headsText.push(`${root}=${changes.head}`);
    } catch (error) {
      state.output.appendLine(`Could not read Git changes in ${root}: ${String(error)}`);
    }
  }
  const signature = signatures.join('\0\0');
  if (!state.currentForced && signature === state.lastSignature && state.waitingFiles.size === 0) {
    return;
  }
  const heads = headsText.join('\0');
  if (state.currentForced || heads !== state.lastHeads) {
    // A new commit (or "Refresh"): nothing from earlier runs can be trusted.
    state.cache = { lookups: new Map(), symbols: new Map() };
    state.fileDefinitions = new Map();
    state.lastDiffTexts = new Map();
    state.lastHeads = heads;
  }

  const started = Date.now();
  state.output.appendLine(`[${new Date().toLocaleTimeString()}] ${files.length} changed files in ${roots.length} repositories`);
  const filesByPath = new Map<string, FileChange>();
  const diffTexts = new Map<string, string>();
  for (const file of files) {
    filesByPath.set(file.absolutePath, file);
    diffTexts.set(file.absolutePath, file.diffText);
  }
  const changedFiles = await findFilesChangedSinceLastRun(diffTexts);
  for (const filePath of changedFiles.keys()) {
    state.cache.symbols.delete(filePath);
  }
  state.output.appendLine(`  ${changedFiles.size} files changed since the previous run`);

  progress.report({ message: 'finding changed definitions' });
  const definitions = await findChangedDefinitions(
    files,
    state.oldVersionsFolder,
    state.cache.symbols,
    state.fileDefinitions,
    state.answeredLanguages,
    state.output,
  );
  // A file asked before its language support answered anything: if that support answered later in
  // this run, it is running now, so run again at once (everything else is reused). If no language
  // support has answered at all yet, wait for the next event (Git change, tab switch, save).
  let runAgain = false;
  state.waitingFiles = new Set();
  for (const [filePath, languageId] of definitions.unanswered) {
    if (state.answeredLanguages.has(languageId)) {
      runAgain = true;
    } else if (state.answeredLanguages.size === 0) {
      state.waitingFiles.add(filePath);
    }
  }
  if (runAgain) {
    state.output.appendLine('  some files were asked before the language support was ready; running again');
  } else if (state.waitingFiles.size > 0) {
    state.output.appendLine(`  no language support has answered yet; ${state.waitingFiles.size} files wait for the next event`);
  }
  state.output.appendLine(`  ${definitions.changed.length} changed definitions, ${definitions.removed.length} removed`);

  progress.report({ message: 'finding users, level by level' });
  // With nothing drawn yet, show marks as they are found; otherwise keep the previous marks
  // until this run is complete, so they don't vanish and slowly come back on every save.
  const marks: Marks = new Map();
  state.progressive = state.marks.size === 0;
  if (state.progressive) {
    state.marks = marks;
    state.filesByPath = filesByPath;
  }
  state.currentProgress = progress;
  await findAffectedLines(
    definitions.changed,
    definitions.removed,
    filesByPath,
    roots,
    state.cache,
    changedFiles,
    marks,
    lookupProgress,
    state.output,
  );

  state.marks = marks;
  state.filesByPath = filesByPath;
  state.lastSignature = signature;
  state.lastDiffTexts = diffTexts;
  state.progressive = false;
  if (runAgain) {
    state.lastSignature = '';
    state.pending = true;
  }
  state.panel.refresh();
  drawAll();

  const counts = countMarkedLines();
  state.output.appendLine(
    `  ${counts.direct} lines use a change directly, ${counts.indirect} more are further away, ` +
      `in ${marks.size} files (${Date.now() - started} ms)`,
  );
  state.statusItem.text = `$(references) ${counts.direct} + ${counts.indirect}`;
  state.statusItem.tooltip =
    `Changed References: ${counts.direct} unchanged lines use something changed in your uncommitted work ` +
    `directly, and ${counts.indirect} more are further down the chain. Click to refresh.`;
  state.statusItem.show();

  try {
    await saveWork(state.savedWorkFile);
  } catch (error) {
    state.output.appendLine(`  could not save this run's work for next time: ${String(error)}`);
  }
}

// A file's content is HEAD's plus its part of the diff, so with HEAD unchanged, a file changed
// between two runs exactly when its part of the diff did.
async function findFilesChangedSinceLastRun(diffTexts: Map<string, string>): Promise<ChangedFiles> {
  const changed: ChangedFiles = new Map();
  const paths = new Set<string>([...diffTexts.keys(), ...state.lastDiffTexts.keys()]);
  for (const filePath of paths) {
    if (diffTexts.get(filePath) === state.lastDiffTexts.get(filePath)) {
      continue;
    }
    let text = '';
    try {
      text = await fs.readFile(filePath, 'utf8');
    } catch {
      text = ''; // deleted
    }
    changed.set(filePath, text);
  }
  return changed;
}

const lookupProgress = { report: reportLookupProgress };

// Called after each definition is looked up.
function reportLookupProgress(done: number, total: number): void {
  state.currentProgress?.report({ message: `looked up ${done} of ${total} definitions so far` });
  if (state.progressive) {
    drawAll();
    state.panel.refresh();
    const counts = countMarkedLines();
    state.statusItem.text = `$(sync~spin) ${counts.direct} + ${counts.indirect}`;
    state.statusItem.tooltip = `Changed References: still looking (${done} of ${total} definitions so far).`;
    state.statusItem.show();
  }
}
