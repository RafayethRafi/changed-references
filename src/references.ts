// Steps 3 and 4, at every depth: find the lines that use each changed definition, then the
// definitions those lines sit in, then the lines that use those, and so on until nothing new
// turns up. Lines that changed themselves are not marked.

import * as path from 'path';
import * as vscode from 'vscode';
import { ChangedDefinition, definitionsAt, readSymbols, RemovedDefinition, SymbolNode } from './definitions';
import { FileChange, NameMatch, searchName } from './git';
import { state } from './state';

// Where a chain of uses starts: the definition that actually changed.
export interface Origin {
  name: string;
  filePath: string;
  relativePath: string;
  line: number;
  removed: boolean;
}

// A definition whose behaviour may have changed: it changed itself (depth 0), or it uses one
// that did (depth 1 and deeper).
interface Affected {
  key: string;
  name: string;
  path: string;
  uri: vscode.Uri;
  position: vscode.Position;
  depth: number;
  // The affected definition it uses, one step closer to the change.
  via: Affected | undefined;
  origin: Origin;
  // Set for a removed definition, whose users are found by name.
  removed: RemovedDefinition | undefined;
  // Its users are marked but not followed deeper (see ChangedDefinition.shallow).
  shallow: boolean;
}

export interface Use {
  filePath: string;
  line: number;
  // The definitions this line sits in (its function, class field, ...), which become affected in
  // turn. Worked out from the use's file when first needed; undefined until then. It stays right
  // as long as the lookup is reused, because a change to the use's file ends that.
  containers: Container[] | undefined;
}

export interface Container {
  name: string;
  path: string;
  line: number;
  character: number;
  shallow: boolean;
}

// What one lookup found, kept between runs (and saved to disk) and reused while nothing it
// depends on changed.
export interface CachedLookup {
  name: string;
  filePath: string;
  position: string;
  uses: Use[];
}

// Everything kept between runs. Cleared when HEAD moves or on "Refresh".
export interface RunCache {
  lookups: Map<string, CachedLookup>;
  symbols: Map<string, SymbolNode[]>;
}

// Files whose content differs from the previous run, with their current text.
export type ChangedFiles = Map<string, string>;

export interface Reason {
  // How many steps from the change: 1 = uses the changed definition directly.
  depth: number;
  // Names from the definition this line uses down to the one that changed.
  chain: string[];
  // The definition this line uses directly.
  usedName: string;
  usedFilePath: string;
  usedLine: number;
  origin: Origin;
}

// File path -> line (0-based) -> why that line is marked.
export type Marks = Map<string, Map<number, Reason[]>>;

export interface Progress {
  // Called after each definition is looked up.
  report(done: number, total: number): void;
}

export async function findAffectedLines(
  changed: ChangedDefinition[],
  removed: RemovedDefinition[],
  filesByPath: Map<string, FileChange>,
  roots: string[],
  cache: RunCache,
  changedFiles: ChangedFiles,
  marks: Marks,
  progress: Progress,
  log: vscode.OutputChannel,
): Promise<void> {
  const queue: Affected[] = [];
  const seen = new Set<string>();
  const run = { looked: 0, reused: 0, anyAnswer: false };

  for (const definition of changed) {
    const key = definitionKey(definition.uri.fsPath, definition.path);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    queue.push({
      key,
      name: definition.name,
      path: definition.path,
      uri: definition.uri,
      position: definition.position,
      depth: 0,
      via: undefined,
      origin: {
        name: definition.name,
        filePath: definition.file.absolutePath,
        relativePath: definition.file.relativePath,
        line: definition.position.line,
        removed: false,
      },
      removed: undefined,
      shallow: definition.shallow,
    });
  }
  for (const definition of removed) {
    queue.push({
      key: `removed:${definition.file.absolutePath}#${definition.name}`,
      name: definition.name,
      path: definition.name,
      uri: vscode.Uri.file(definition.file.absolutePath),
      position: new vscode.Position(definition.oldLine, 0),
      depth: 0,
      via: undefined,
      origin: {
        name: definition.name,
        filePath: definition.file.absolutePath,
        relativePath: definition.file.relativePath,
        line: definition.oldLine,
        removed: true,
      },
      removed: definition,
      shallow: false,
    });
  }

  // Breadth first, so each line gets its shortest chain.
  let index = 0;
  while (index < queue.length) {
    const definition = queue[index];
    index += 1;
    const uses = await findUses(definition, cache, changedFiles, run);

    let marked = 0;
    for (const use of uses) {
      if (!isInside(use.filePath, roots) || isChangedLine(filesByPath, use.filePath, use.line)) {
        continue;
      }
      addReason(marks, use.filePath, use.line, {
        depth: definition.depth + 1,
        chain: chainOf(definition),
        usedName: definition.name,
        usedFilePath: definition.uri.fsPath,
        usedLine: definition.position.line,
        origin: definition.origin,
      });
      marked += 1;
      if (definition.shallow) {
        continue;
      }

      // The definition this line sits in is affected too: queue it for the next level.
      for (const container of await containersOf(use, cache.symbols)) {
        const key = definitionKey(use.filePath, container.path);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        queue.push({
          key,
          name: container.name,
          path: container.path,
          uri: vscode.Uri.file(use.filePath),
          position: new vscode.Position(container.line, container.character),
          depth: definition.depth + 1,
          via: definition,
          origin: definition.origin,
          removed: undefined,
          shallow: container.shallow,
        });
      }
    }
    log.appendLine(
      `  [depth ${definition.depth}] ${definition.path} (${relative(definition.uri.fsPath, roots)}): ` +
        `${uses.length} uses, ${marked} marked`,
    );
    progress.report(index, queue.length);
  }
  log.appendLine(`  ${run.looked} lookups made, ${run.reused} reused from earlier runs`);
}

// Remembered in the use, so a reused lookup needs no symbols from the language support.
async function containersOf(use: Use, symbolCache: Map<string, SymbolNode[]>): Promise<Container[]> {
  if (use.containers) {
    return use.containers;
  }
  const nodes = await symbolsFor(use.filePath, symbolCache);
  if (!nodes) {
    return []; // the language support didn't answer: work it out again next time
  }
  const containers: Container[] = [];
  for (const counted of definitionsAt(nodes, use.line)) {
    containers.push({
      name: counted.node.name,
      path: counted.node.path,
      line: counted.node.selectionRange.start.line,
      character: counted.node.selectionRange.start.character,
      shallow: counted.shallow,
    });
  }
  use.containers = containers;
  return containers;
}

async function findUses(
  definition: Affected,
  cache: RunCache,
  changedFiles: ChangedFiles,
  run: { looked: number; reused: number; anyAnswer: boolean },
): Promise<Use[]> {
  const position = `${definition.position.line}:${definition.position.character}`;
  const cached = cache.lookups.get(definition.key);
  if (cached && cached.position === position && isStillValid(cached, changedFiles)) {
    run.reused += 1;
    return cached.uses;
  }
  const uses = definition.removed
    ? await findUsesByName(definition.removed, cache.symbols)
    : await findUsesByReference(definition);
  run.looked += 1;
  if (uses.length > 0) {
    run.anyAnswer = true;
  }
  // An empty answer before any lookup has answered may mean the language support isn't ready yet.
  if (uses.length > 0 || run.anyAnswer) {
    cache.lookups.set(definition.key, { name: definition.name, filePath: definition.uri.fsPath, position, uses });
  } else {
    cache.lookups.delete(definition.key);
  }
  return uses;
}

// A lookup can only come out differently if the definition's file changed, a file it found a use
// in changed, or a changed file now mentions the name (a new use).
function isStillValid(cached: CachedLookup, changedFiles: ChangedFiles): boolean {
  if (changedFiles.has(cached.filePath)) {
    return false;
  }
  for (const use of cached.uses) {
    if (changedFiles.has(use.filePath)) {
      return false;
    }
  }
  for (const text of changedFiles.values()) {
    if (containsWord(text, cached.name)) {
      return false;
    }
  }
  return true;
}

export function containsWord(text: string, word: string): boolean {
  let from = text.indexOf(word);
  while (from !== -1) {
    const before = from === 0 ? '' : text[from - 1];
    const after = text[from + word.length] ?? '';
    if (!/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after)) {
      return true;
    }
    from = text.indexOf(word, from + 1);
  }
  return false;
}

async function findUsesByReference(definition: Affected): Promise<Use[]> {
  const locations = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[] | undefined>(
    'vscode.executeReferenceProvider',
    definition.uri,
    definition.position,
  );
  const uses: Use[] = [];
  for (const location of locations ?? []) {
    const uri = 'uri' in location ? location.uri : location.targetUri;
    const range = 'range' in location ? location.range : location.targetRange;
    if (uri.scheme !== 'file') {
      continue;
    }
    if (uri.fsPath === definition.uri.fsPath && range.start.line === definition.position.line) {
      continue; // the definition's own name
    }
    uses.push({ filePath: uri.fsPath, line: range.start.line, containers: undefined });
  }
  return uses;
}

// A removed definition can't be looked up any more, so its users are found by name, keeping only
// the matches where the name doesn't lead to something that still exists.
async function findUsesByName(definition: RemovedDefinition, symbolCache: Map<string, SymbolNode[]>): Promise<Use[]> {
  const extensions = extensionsForLanguage(definition.languageId, definition.file.relativePath);
  const uses: Use[] = [];
  for (const match of await searchName(definition.file.repoRoot, definition.name)) {
    if (!extensions.has(path.extname(match.absolutePath).toLowerCase())) {
      continue;
    }
    if (await usesRemovedName(match, symbolCache)) {
      uses.push({ filePath: match.absolutePath, line: match.line, containers: undefined });
    }
  }
  return uses;
}

// Asks the editor where the name at this match leads ("Go to Definition"):
// - to a definition that exists (e.g. that file's own `logger`): not a use of the removed one;
// - only to an import of the name: a use of the removed one;
// - nowhere: either a comment or string (skip) or a name whose import is now broken (keep). The
//   editor's hover describes a real name (e.g. "(import) legacy_helper: Any") but not a comment
//   word; our own hover is switched off meanwhile, since it would mention the name too.
async function usesRemovedName(match: NameMatch, symbolCache: Map<string, SymbolNode[]>): Promise<boolean> {
  const uri = vscode.Uri.file(match.absolutePath);
  const position = new vscode.Position(match.line, match.character);
  const targets = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[] | undefined>(
    'vscode.executeDefinitionProvider',
    uri,
    position,
  );
  if (targets && targets.length > 0) {
    for (const target of targets) {
      const targetUri = 'uri' in target ? target.uri : target.targetUri;
      const targetPosition =
        'range' in target ? target.range.start : (target.targetSelectionRange ?? target.targetRange).start;
      if (targetUri.scheme === 'file' && (await isDefinitionAt(targetUri.fsPath, targetPosition, symbolCache))) {
        return false;
      }
    }
    return true;
  }
  state.ownHoverOff = true;
  let hovers: vscode.Hover[] | undefined;
  try {
    hovers = await vscode.commands.executeCommand<vscode.Hover[] | undefined>('vscode.executeHoverProvider', uri, position);
  } finally {
    state.ownHoverOff = false;
  }
  for (const hover of hovers ?? []) {
    for (const content of hover.contents) {
      const text = typeof content === 'string' ? content : content.value;
      if (containsWord(text, match.name)) {
        return true;
      }
    }
  }
  return false;
}

async function isDefinitionAt(
  filePath: string,
  position: vscode.Position,
  symbolCache: Map<string, SymbolNode[]>,
): Promise<boolean> {
  return containsSelection((await symbolsFor(filePath, symbolCache)) ?? [], position);
}

function containsSelection(nodes: SymbolNode[], position: vscode.Position): boolean {
  for (const node of nodes) {
    if (node.selectionRange.contains(position) || containsSelection(node.children, position)) {
      return true;
    }
  }
  return false;
}

// undefined when the language support gave no answer.
async function symbolsFor(filePath: string, cache: Map<string, SymbolNode[]>): Promise<SymbolNode[] | undefined> {
  const cached = cache.get(filePath);
  if (cached) {
    return cached;
  }
  let nodes: SymbolNode[] | undefined;
  try {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    nodes = await readSymbols(document.uri);
  } catch {
    nodes = undefined;
  }
  // No answer may mean the language support isn't ready: ask again next time.
  if (nodes) {
    cache.set(filePath, nodes);
  }
  return nodes;
}

function chainOf(definition: Affected): string[] {
  const chain: string[] = [];
  let step: Affected | undefined = definition;
  while (step) {
    chain.push(step.name);
    step = step.via;
  }
  return chain;
}

function definitionKey(filePath: string, symbolPath: string): string {
  return `${filePath}#${symbolPath}`;
}

function relative(filePath: string, roots: string[]): string {
  for (const root of roots) {
    if (filePath.startsWith(root + path.sep)) {
      return filePath.slice(root.length + 1);
    }
  }
  return filePath;
}

function isChangedLine(filesByPath: Map<string, FileChange>, filePath: string, line: number): boolean {
  const file = filesByPath.get(filePath);
  if (!file) {
    return false;
  }
  if (file.status === 'untracked' || file.status === 'added') {
    return true;
  }
  return file.addedLines.has(line);
}

function isInside(filePath: string, roots: string[]): boolean {
  for (const root of roots) {
    if (filePath.startsWith(root + path.sep)) {
      return true;
    }
  }
  return false;
}

function addReason(marks: Marks, filePath: string, line: number, reason: Reason): void {
  let lines = marks.get(filePath);
  if (!lines) {
    lines = new Map();
    marks.set(filePath, lines);
  }
  let reasons = lines.get(line);
  if (!reasons) {
    reasons = [];
    lines.set(line, reasons);
  }
  for (const existing of reasons) {
    if (existing.usedName === reason.usedName && existing.usedFilePath === reason.usedFilePath) {
      return;
    }
  }
  reasons.push(reason);
}

export function lineDepth(reasons: Reason[]): number {
  let depth = Infinity;
  for (const reason of reasons) {
    depth = Math.min(depth, reason.depth);
  }
  return depth;
}

// File extensions the editor associates with a language, read from the installed extensions.
function extensionsForLanguage(languageId: string, fallbackPath: string): Set<string> {
  const result = new Set<string>([path.extname(fallbackPath).toLowerCase()]);
  for (const extension of vscode.extensions.all) {
    const languages = extension.packageJSON?.contributes?.languages;
    if (!Array.isArray(languages)) {
      continue;
    }
    for (const language of languages) {
      if (language?.id === languageId && Array.isArray(language.extensions)) {
        for (const extensionName of language.extensions) {
          result.add(String(extensionName).toLowerCase());
        }
      }
    }
  }
  return result;
}
