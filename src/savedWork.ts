// Saves what the runs worked out to disk, so reloading the window doesn't start from nothing.
// What is saved is trusted exactly as far as it is within one session: per file while that file's
// part of the diff is the same, and not at all once HEAD has moved.

import { promises as fs } from 'fs';
import * as vscode from 'vscode';
import { ChangedDefinition, FileDefinitions, RemovedDefinition } from './definitions';
import { FileChange } from './git';
import { CachedLookup } from './references';
import { state } from './state';

// Raise when the saved shape changes, so an older file is ignored instead of misread.
const formatVersion = 1;

interface SavedDefinition {
  name: string;
  path: string;
  line: number;
  character: number;
  shallow: boolean;
}

interface SavedRemoved {
  name: string;
  oldLine: number;
  languageId: string;
}

interface SavedFile {
  diffText: string;
  changed: SavedDefinition[];
  removed: SavedRemoved[];
}

interface SavedWork {
  version: number;
  heads: string;
  diffTexts: [string, string][];
  files: [string, SavedFile][];
  lookups: [string, CachedLookup][];
}

export async function saveWork(filePath: string): Promise<void> {
  const files: [string, SavedFile][] = [];
  for (const [path, definitions] of state.fileDefinitions) {
    const changed: SavedDefinition[] = [];
    for (const definition of definitions.changed) {
      changed.push({
        name: definition.name,
        path: definition.path,
        line: definition.position.line,
        character: definition.position.character,
        shallow: definition.shallow,
      });
    }
    const removed: SavedRemoved[] = [];
    for (const definition of definitions.removed) {
      removed.push({ name: definition.name, oldLine: definition.oldLine, languageId: definition.languageId });
    }
    files.push([path, { diffText: definitions.diffText, changed, removed }]);
  }
  const saved: SavedWork = {
    version: formatVersion,
    heads: state.lastHeads,
    diffTexts: [...state.lastDiffTexts],
    files,
    lookups: [...state.cache.lookups],
  };
  // Written beside, then moved into place, so a window closed mid-write never leaves half a file.
  const temporary = `${filePath}.writing`;
  await fs.writeFile(temporary, JSON.stringify(saved), 'utf8');
  await fs.rename(temporary, filePath);
}

// Fills the caches from the saved file; leaves them empty if there is none or it can't be read.
export async function loadWork(filePath: string): Promise<boolean> {
  let saved: SavedWork;
  try {
    saved = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return false;
  }
  if (saved.version !== formatVersion) {
    return false;
  }
  state.lastHeads = saved.heads;
  state.lastDiffTexts = new Map(saved.diffTexts);
  state.cache.lookups = new Map(saved.lookups);
  state.fileDefinitions = new Map();
  for (const [path, file] of saved.files) {
    state.fileDefinitions.set(path, restoreFile(path, file));
  }
  return true;
}

function restoreFile(path: string, saved: SavedFile): FileDefinitions {
  // The file details are replaced with the current ones whenever the saved answer is reused
  // (findChangedDefinitions only reuses it while the diff text is equal), so a stand-in is enough.
  const file: FileChange = {
    repoRoot: '',
    relativePath: '',
    absolutePath: path,
    status: 'modified',
    base: '',
    addedLines: new Set(),
    removedOldLines: new Set(),
    diffText: saved.diffText,
  };
  const uri = vscode.Uri.file(path);
  const changed: ChangedDefinition[] = [];
  for (const definition of saved.changed) {
    changed.push({
      name: definition.name,
      path: definition.path,
      uri,
      position: new vscode.Position(definition.line, definition.character),
      file,
      shallow: definition.shallow,
    });
  }
  const removed: RemovedDefinition[] = [];
  for (const definition of saved.removed) {
    removed.push({ name: definition.name, file, oldLine: definition.oldLine, languageId: definition.languageId });
  }
  return { diffText: saved.diffText, changed, removed };
}
