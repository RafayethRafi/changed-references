// Step 2: turn changed lines into changed definitions, using the editor's language support.

import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FileChange, readBaseVersion } from './git';

export interface SymbolNode {
  name: string;
  // Names from the outermost definition down, joined by dots, e.g. "OrderRequest.coupon".
  path: string;
  kind: vscode.SymbolKind;
  range: vscode.Range;
  selectionRange: vscode.Range;
  children: SymbolNode[];
}

export interface ChangedDefinition {
  name: string;
  path: string;
  uri: vscode.Uri;
  position: vscode.Position;
  file: FileChange;
  // Changed only through some of its members (a class whose fields changed, or that lost a
  // method): its direct users are marked, but only the changed members are followed deeper.
  shallow: boolean;
}

// One definition that a line counts towards, and whether only some of its members are involved.
export interface CountedDefinition {
  node: SymbolNode;
  shallow: boolean;
}

// Step 2's answer for one file, reused while the file's part of the diff stays the same.
export interface FileDefinitions {
  diffText: string;
  changed: ChangedDefinition[];
  removed: RemovedDefinition[];
}

export interface RemovedDefinition {
  name: string;
  file: FileChange;
  oldLine: number;
  languageId: string;
}

export interface DefinitionResult {
  changed: ChangedDefinition[];
  removed: RemovedDefinition[];
  // Files asked before their language support had answered anything, with their language.
  unanswered: Map<string, string>;
}

const callableKinds = new Set([vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor]);
const containerKinds = new Set([
  vscode.SymbolKind.Class,
  vscode.SymbolKind.Struct,
  vscode.SymbolKind.Interface,
  vscode.SymbolKind.Enum,
]);
const memberKinds = new Set([
  vscode.SymbolKind.Field,
  vscode.SymbolKind.Property,
  vscode.SymbolKind.Variable,
  vscode.SymbolKind.Constant,
  vscode.SymbolKind.EnumMember,
]);
const transparentKinds = new Set([
  vscode.SymbolKind.File,
  vscode.SymbolKind.Module,
  vscode.SymbolKind.Namespace,
  vscode.SymbolKind.Package,
]);

type RawSymbol = vscode.DocumentSymbol | vscode.SymbolInformation;

export async function readSymbols(uri: vscode.Uri): Promise<SymbolNode[] | undefined> {
  const raw = await vscode.commands.executeCommand<RawSymbol[] | undefined>(
    'vscode.executeDocumentSymbolProvider',
    uri,
  );
  if (!raw || raw.length === 0) {
    return undefined;
  }
  if ('children' in raw[0] && 'selectionRange' in raw[0]) {
    return toNodes(raw as vscode.DocumentSymbol[], '');
  }
  return nestByRange(raw as vscode.SymbolInformation[]);
}

function toNodes(symbols: vscode.DocumentSymbol[], parentPath: string): SymbolNode[] {
  const nodes: SymbolNode[] = [];
  for (const symbol of symbols) {
    const nodePath = parentPath === '' ? symbol.name : `${parentPath}.${symbol.name}`;
    nodes.push({
      name: symbol.name,
      path: nodePath,
      kind: symbol.kind,
      range: symbol.range,
      selectionRange: symbol.selectionRange,
      children: toNodes(symbol.children ?? [], nodePath),
    });
  }
  return nodes;
}

// Older providers return a flat list; rebuild the tree from which range contains which.
function nestByRange(symbols: vscode.SymbolInformation[]): SymbolNode[] {
  const sorted = [...symbols].sort(compareByStart);
  const roots: SymbolNode[] = [];
  const stack: SymbolNode[] = [];
  for (const symbol of sorted) {
    const range = symbol.location.range;
    while (stack.length > 0 && !stack[stack.length - 1].range.contains(range)) {
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    const node: SymbolNode = {
      name: symbol.name,
      path: parent ? `${parent.path}.${symbol.name}` : symbol.name,
      kind: symbol.kind,
      range,
      selectionRange: new vscode.Range(range.start, range.start),
      children: [],
    };
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    stack.push(node);
  }
  return roots;
}

function compareByStart(left: vscode.SymbolInformation, right: vscode.SymbolInformation): number {
  const byStart = left.location.range.start.compareTo(right.location.range.start);
  if (byStart !== 0) {
    return byStart;
  }
  // Same start: the larger range is the parent and must come first.
  return right.location.range.end.compareTo(left.location.range.end);
}

export function indexByPath(nodes: SymbolNode[], index: Map<string, SymbolNode> = new Map()): Map<string, SymbolNode> {
  for (const node of nodes) {
    if (!index.has(node.path)) {
      index.set(node.path, node);
    }
    indexByPath(node.children, index);
  }
  return index;
}

// The definitions containing a line, outermost first, skipping modules and namespaces.
function chainAt(nodes: SymbolNode[], line: number): SymbolNode[] {
  const chain: SymbolNode[] = [];
  let level = nodes;
  let found = true;
  while (found) {
    found = false;
    for (const node of level) {
      if (node.range.start.line <= line && line <= node.range.end.line) {
        if (!transparentKinds.has(node.kind)) {
          chain.push(node);
        }
        level = node.children;
        found = true;
        break;
      }
    }
  }
  return chain;
}

// Which definitions count when this line changed (or uses something that changed):
// - the innermost function, method or class around it;
// - a class field (e.g. a schema field) counts, and so does its class, but only "shallow":
//   users of the class are marked, while only users of the field are followed deeper;
// - a constructor counts together with its class (every instantiation is affected);
// - any function enclosing the innermost one counts too (its behaviour changed);
// - a module-level constant or variable counts when the line is in no function or class.
// A change inside a method marks users of that method, not every user of its class.
export function definitionsAt(nodes: SymbolNode[], line: number): CountedDefinition[] {
  const chain = chainAt(nodes, line);
  let innermost = -1;
  for (let index = chain.length - 1; index >= 0; index -= 1) {
    if (callableKinds.has(chain[index].kind) || containerKinds.has(chain[index].kind)) {
      innermost = index;
      break;
    }
  }
  if (innermost === -1) {
    if (chain.length > 0 && memberKinds.has(chain[0].kind)) {
      return [{ node: chain[0], shallow: false }];
    }
    return [];
  }

  const node = chain[innermost];
  const child = chain[innermost + 1];
  const parent = chain[innermost - 1];
  const result: CountedDefinition[] = [];
  if (containerKinds.has(node.kind) && child && memberKinds.has(child.kind)) {
    result.push({ node: child, shallow: false });
    result.push({ node, shallow: true });
  } else if (containerKinds.has(node.kind) && line > node.selectionRange.end.line) {
    // In the class body but in no member: a comment, blank line or docstring. Only the class's
    // own header (decorators, name, base classes) makes the whole class count.
    result.push({ node, shallow: true });
  } else {
    result.push({ node, shallow: false });
  }
  if (node.kind === vscode.SymbolKind.Constructor && parent && containerKinds.has(parent.kind)) {
    result.push({ node: parent, shallow: false });
  }
  for (let index = innermost - 1; index >= 0; index -= 1) {
    if (callableKinds.has(chain[index].kind)) {
      result.push({ node: chain[index], shallow: false });
    }
  }
  return result;
}

function isFullyAdded(node: SymbolNode, file: FileChange): boolean {
  for (let line = node.range.start.line; line <= node.range.end.line; line += 1) {
    if (!file.addedLines.has(line)) {
      return false;
    }
  }
  return true;
}

// The base version is written to a private folder so the language support can read its symbols.
async function readBaseSymbols(
  file: FileChange,
  oldVersionsFolder: string,
): Promise<{ nodes: SymbolNode[] | undefined; languageId: string }> {
  const content = await readBaseVersion(file);
  const hash = createHash('sha1').update(file.relativePath).update('\0').update(content).digest('hex').slice(0, 16);
  const folder = path.join(oldVersionsFolder, hash);
  const filePath = path.join(folder, path.basename(file.relativePath));
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(filePath, content, 'utf8');
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  return { nodes: await readSymbols(document.uri), languageId: document.languageId };
}

// "changed" here: path -> how it counts. Full wins over shallow.
function count(changedHere: Map<string, CountedDefinition>, counted: CountedDefinition): void {
  const existing = changedHere.get(counted.node.path);
  if (!existing || (existing.shallow && !counted.shallow)) {
    changedHere.set(counted.node.path, counted);
  }
}

export async function findChangedDefinitions(
  files: FileChange[],
  oldVersionsFolder: string,
  symbolCache: Map<string, SymbolNode[]>,
  fileCache: Map<string, FileDefinitions>,
  // Languages whose support has given symbols for some file: it is running, so "no symbols" for
  // another file of that language is a real answer. Filled in as answers come.
  answeredLanguages: Set<string>,
  log: vscode.OutputChannel,
): Promise<DefinitionResult> {
  const result: DefinitionResult = { changed: [], removed: [], unanswered: new Map() };
  let reused = 0;

  for (const file of files) {
    // A brand-new file has no users that weren't edited too, so it needs no lookups.
    if (file.status === 'untracked') {
      continue;
    }
    const cached = fileCache.get(file.absolutePath);
    if (cached && cached.diffText === file.diffText) {
      for (const definition of cached.changed) {
        result.changed.push({ ...definition, file });
      }
      for (const definition of cached.removed) {
        result.removed.push({ ...definition, file });
      }
      reused += 1;
      continue;
    }
    const found = await findInFile(file, oldVersionsFolder, symbolCache, answeredLanguages, result, log);
    if (found) {
      fileCache.set(file.absolutePath, found);
      result.changed.push(...found.changed);
      result.removed.push(...found.removed);
    } else {
      fileCache.delete(file.absolutePath);
    }
  }
  log.appendLine(`  reused step 2 for ${reused} unchanged files`);
  return result;
}

// Returns undefined when the language support gave no answer, so nothing is remembered.
async function findInFile(
  file: FileChange,
  oldVersionsFolder: string,
  symbolCache: Map<string, SymbolNode[]>,
  answeredLanguages: Set<string>,
  result: DefinitionResult,
  log: vscode.OutputChannel,
): Promise<FileDefinitions | undefined> {
  const found: FileDefinitions = { diffText: file.diffText, changed: [], removed: [] };
  let answered = true;
  const uri = vscode.Uri.file(file.absolutePath);
  let newNodes: SymbolNode[] = [];
  if (file.status !== 'deleted') {
    let languageId: string;
    try {
      languageId = (await vscode.workspace.openTextDocument(uri)).languageId;
    } catch (error) {
      log.appendLine(`  skipped ${file.relativePath}: could not open it (${String(error)})`);
      return found;
    }
    const symbols = await readSymbols(uri);
    if (symbols) {
      symbolCache.set(file.absolutePath, symbols);
      answeredLanguages.add(languageId);
    } else if (!answeredLanguages.has(languageId)) {
      log.appendLine(`  ${file.relativePath}: no symbols yet (no language support, or it is still starting)`);
      result.unanswered.set(file.absolutePath, languageId);
      answered = false;
    }
    newNodes = symbols ?? [];
  }
  const newIndex = indexByPath(newNodes);
  const changedHere = new Map<string, CountedDefinition>();

  for (const line of file.addedLines) {
    for (const counted of definitionsAt(newNodes, line)) {
      count(changedHere, counted);
    }
  }

  let oldIndex: Map<string, SymbolNode> | undefined;
  if (file.removedOldLines.size > 0 && file.status !== 'added') {
    try {
      const base = await readBaseSymbols(file, oldVersionsFolder);
      if (base.nodes) {
        answeredLanguages.add(base.languageId);
        oldIndex = indexByPath(base.nodes);
        const removedPaths = new Set<string>();
        for (const line of file.removedOldLines) {
          for (const counted of definitionsAt(base.nodes, line)) {
            if (removedPaths.has(counted.node.path)) {
              continue;
            }
            removedPaths.add(counted.node.path);
            resolveOldDefinition(counted, newIndex, changedHere, file, base.languageId, found);
          }
        }
      } else if (!answeredLanguages.has(base.languageId)) {
        log.appendLine(`  ${file.relativePath}: no symbols yet for the base version`);
        result.unanswered.set(file.absolutePath, base.languageId);
        answered = false;
      }
    } catch (error) {
      log.appendLine(`  ${file.relativePath}: could not read the base version (${String(error)})`);
    }
  }

  for (const counted of changedHere.values()) {
    const node = counted.node;
    // A definition that is entirely new and didn't exist before has no users that weren't edited.
    const existedBefore = oldIndex ? oldIndex.has(node.path) : file.removedOldLines.size > 0;
    if (isFullyAdded(node, file) && !existedBefore) {
      continue;
    }
    found.changed.push({
      name: node.name,
      path: node.path,
      uri,
      position: node.selectionRange.start,
      file,
      shallow: counted.shallow,
    });
  }
  return answered ? found : undefined;
}

// A definition touched by removed lines: if it still exists, it changed. If it is gone, its
// nearest surviving parent changed only through a member (shallow: a class that lost a method);
// if nothing survives, it was removed, and its users are found by name.
function resolveOldDefinition(
  counted: CountedDefinition,
  newIndex: Map<string, SymbolNode>,
  changedHere: Map<string, CountedDefinition>,
  file: FileChange,
  languageId: string,
  found: FileDefinitions,
): void {
  const segments = counted.node.path.split('.');
  for (let length = segments.length; length >= 1; length -= 1) {
    const survivor = newIndex.get(segments.slice(0, length).join('.'));
    if (survivor) {
      const shallow = length === segments.length ? counted.shallow : true;
      count(changedHere, { node: survivor, shallow });
      return;
    }
  }
  if (!found.removed.some(isSameRemoved, { name: segments[0], file })) {
    found.removed.push({ name: segments[0], file, oldLine: counted.node.selectionRange.start.line, languageId });
  }
}

function isSameRemoved(this: { name: string; file: FileChange }, entry: RemovedDefinition): boolean {
  return entry.name === this.name && entry.file === this.file;
}
