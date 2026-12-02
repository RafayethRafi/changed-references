// Talks to Git: which lines changed, the old version of a file, and a plain name search.

import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { parseDiff } from './diff';

const execFileAsync = promisify(execFile);

export interface FileChange {
  repoRoot: string;
  relativePath: string;
  absolutePath: string;
  status: 'modified' | 'added' | 'deleted' | 'untracked';
  // What the working tree is compared against: HEAD, or the empty tree in a repo with no commits.
  base: string;
  addedLines: Set<number>;
  removedOldLines: Set<number>;
  // This file's part of the diff (for an untracked file: its size and modification time): equal
  // between two runs means the file is equal.
  diffText: string;
}

export interface RepositoryChanges {
  root: string;
  // The commit HEAD points to ('' when there are no commits). When it moves, nothing is reused.
  head: string;
  files: FileChange[];
  // The raw diff plus the untracked names: if this is unchanged, so is everything we compute.
  signature: string;
}

export async function runGit(root: string, args: string[]): Promise<string> {
  // --no-optional-locks: never rewrite the index, so our own calls don't wake the Git extension.
  const result = await execFileAsync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: Infinity,
  });
  return result.stdout;
}

export async function findRepositoryRoot(folder: string): Promise<string | undefined> {
  try {
    return (await runGit(folder, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    return undefined;
  }
}

async function findHead(root: string): Promise<string> {
  try {
    return (await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
  } catch {
    return '';
  }
}

async function findBase(root: string, head: string): Promise<string> {
  if (head !== '') {
    return 'HEAD';
  }
  // No commits yet: compare against the empty tree.
  return (await runGit(root, ['hash-object', '-t', 'tree', '/dev/null'])).trim();
}

export async function readRepositoryChanges(root: string): Promise<RepositoryChanges> {
  const head = await findHead(root);
  const base = await findBase(root, head);
  const diffText = await runGit(root, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '-U0',
    base,
    '--',
  ]);
  const files: FileChange[] = [];
  for (const parsed of parseDiff(diffText)) {
    files.push({
      repoRoot: root,
      relativePath: parsed.relativePath,
      absolutePath: path.join(root, parsed.relativePath),
      status: parsed.status,
      base,
      addedLines: parsed.addedLines,
      removedOldLines: parsed.removedOldLines,
      diffText: parsed.diffText,
    });
  }

  const untrackedText = await runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  const untrackedNames: string[] = [];
  for (const name of untrackedText.split('\0')) {
    if (name === '') {
      continue;
    }
    const absolutePath = path.join(root, name);
    let stamp = 'untracked';
    try {
      const stats = await fs.stat(absolutePath);
      stamp = `untracked ${stats.size} ${stats.mtimeMs}`;
    } catch {
      stamp = 'untracked'; // gone since Git listed it
    }
    untrackedNames.push(`${name}\0${stamp}`);
    files.push({
      repoRoot: root,
      relativePath: name,
      absolutePath,
      status: 'untracked',
      base,
      addedLines: new Set<number>(),
      removedOldLines: new Set<number>(),
      diffText: stamp,
    });
  }

  return { root, head, files, signature: `${root}\0${head}\0${diffText}\0${untrackedNames.join('\0')}` };
}

export async function readBaseVersion(file: FileChange): Promise<string> {
  return runGit(file.repoRoot, ['show', `${file.base}:${file.relativePath}`]);
}

export interface NameMatch {
  name: string;
  absolutePath: string;
  line: number;
  // Where the name starts on the line, in editor characters (0-based).
  character: number;
}

// Every line in the repo (tracked or untracked, not ignored) where `name` appears as a whole word.
export async function searchName(root: string, name: string): Promise<NameMatch[]> {
  let output: string;
  try {
    output = await runGit(root, ['grep', '--untracked', '-n', '-z', '--column', '-I', '-w', '-F', '-e', name, '--']);
  } catch (error) {
    // git grep exits with 1 when nothing matched.
    if ((error as { code?: number }).code === 1) {
      return [];
    }
    throw error;
  }
  const matches: NameMatch[] = [];
  for (const record of output.split('\n')) {
    // path NUL line NUL column NUL text; the column counts bytes from 1.
    const parts = record.split('\0');
    if (parts.length < 4) {
      continue;
    }
    const textBefore = Buffer.from(parts.slice(3).join('\0'), 'utf8').subarray(0, Number(parts[2]) - 1);
    matches.push({
      name,
      absolutePath: path.join(root, parts[0]),
      line: Number(parts[1]) - 1,
      character: textBefore.toString('utf8').length,
    });
  }
  return matches;
}
