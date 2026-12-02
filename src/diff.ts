// Reads the output of `git diff -U0` into changed line numbers per file.

export interface ParsedFile {
  relativePath: string;
  status: 'modified' | 'added' | 'deleted';
  // Lines (0-based) in the current file that were added or rewritten.
  addedLines: Set<number>;
  // Lines (0-based) in the base version that were removed or rewritten.
  removedOldLines: Set<number>;
  // This file's part of the diff, to tell whether the file changed between two runs.
  diffText: string;
}

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseDiff(text: string): ParsedFile[] {
  const files: ParsedFile[] = [];
  let current: ParsedFile | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let oldNext = 0;
  let newNext = 0;

  for (const line of text.split('\n')) {
    if (current && !line.startsWith('diff --git ')) {
      current.diffText += line + '\n';
    }
    // Inside a hunk: consume exactly the number of lines the header announced.
    if (current && (oldLeft > 0 || newLeft > 0)) {
      if (line.startsWith('-')) {
        current.removedOldLines.add(oldNext);
        oldNext += 1;
        oldLeft -= 1;
      } else if (line.startsWith('+')) {
        current.addedLines.add(newNext);
        newNext += 1;
        newLeft -= 1;
      }
      continue;
    }

    if (line.startsWith('diff --git ')) {
      current = {
        relativePath: pathFromDiffGitLine(line.slice('diff --git '.length)),
        status: 'modified',
        addedLines: new Set<number>(),
        removedOldLines: new Set<number>(),
        diffText: line + '\n',
      };
      files.push(current);
      continue;
    }
    if (!current) {
      continue;
    }
    if (line.startsWith('new file mode')) {
      current.status = 'added';
    } else if (line.startsWith('deleted file mode')) {
      current.status = 'deleted';
    } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const filePath = pathFromHeader(line.slice(4));
      if (filePath !== undefined) {
        current.relativePath = filePath;
      }
    } else {
      const match = hunkHeader.exec(line);
      if (match) {
        oldNext = Number(match[1]) - 1;
        oldLeft = match[2] === undefined ? 1 : Number(match[2]);
        newNext = Number(match[3]) - 1;
        newLeft = match[4] === undefined ? 1 : Number(match[4]);
      }
    }
  }
  return files;
}

// "a/x/y.py b/x/y.py" (renames are off, so both halves are the same path).
function pathFromDiffGitLine(rest: string): string {
  if (rest.startsWith('"')) {
    return stripPrefix(unquote(rest.slice(0, closingQuoteIndex(rest) + 1)));
  }
  const length = (rest.length - 5) / 2;
  return rest.slice(2, 2 + length);
}

function pathFromHeader(value: string): string | undefined {
  let text = value.endsWith('\t') ? value.slice(0, -1) : value;
  if (text === '/dev/null') {
    return undefined;
  }
  if (text.startsWith('"')) {
    text = unquote(text);
  }
  return stripPrefix(text);
}

function stripPrefix(text: string): string {
  if (text.startsWith('a/') || text.startsWith('b/')) {
    return text.slice(2);
  }
  return text;
}

function closingQuoteIndex(text: string): number {
  let index = 1;
  while (index < text.length) {
    if (text[index] === '\\') {
      index += 2;
      continue;
    }
    if (text[index] === '"') {
      return index;
    }
    index += 1;
  }
  return text.length - 1;
}

// Git quotes unusual paths C-style: "dir/na\303\257ve \"x\".py".
export function unquote(quoted: string): string {
  const body = quoted.slice(1, quoted.endsWith('"') ? -1 : undefined);
  const bytes: number[] = [];
  const escapes: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '\\': 92, '"': 34 };
  let index = 0;
  while (index < body.length) {
    const char = body[index];
    if (char !== '\\') {
      for (const byte of Buffer.from(char, 'utf8')) {
        bytes.push(byte);
      }
      index += 1;
      continue;
    }
    const next = body[index + 1];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(index + 1, index + 4), 8));
      index += 4;
    } else {
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      index += 2;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}
