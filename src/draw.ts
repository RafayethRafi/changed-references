// Step 5: draw the marks, explain them on hover, and open the diff a hover links to.

import { writeFileSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { lineDepth, Reason } from './references';
import { state } from './state';

// The colours offered in Settings and in "Choose Colour"; keep in step with package.json.
export const presetColors: Record<string, string> = {
  violet: '#A78BFA',
  cyan: '#22D3EE',
  pink: '#F472B6',
  teal: '#2DD4BF',
  amber: '#FFB000',
};
const defaultColor = presetColors.violet;

export interface DecorationTypes {
  // Lines that use a changed definition directly.
  direct: vscode.TextEditorDecorationType;
  // Lines two or more steps away: two thirds of the background, hollow gutter dot.
  indirect: vscode.TextEditorDecorationType;
}

export function createDecorationTypes(): DecorationTypes {
  const config = vscode.workspace.getConfiguration('changedReferences');
  const opacity = config.get<number>('backgroundOpacity', 0.3);
  const rgb = parseHexColor(resolveColor(config)) ?? parseHexColor(defaultColor)!;
  return {
    direct: createDecorationType(rgb, opacity, true),
    indirect: createDecorationType(rgb, (opacity * 2) / 3, false),
  };
}

function createDecorationType(
  rgb: [number, number, number],
  opacity: number,
  filled: boolean,
): vscode.TextEditorDecorationType {
  const solid = `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
  const circle = filled
    ? `<circle cx="8" cy="8" r="3.5" fill="${solid}"/>`
    : `<circle cx="8" cy="8" r="3" fill="none" stroke="${solid}" stroke-width="1.5"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">${circle}</svg>`;
  // A real file in the extension's storage: the most dependable way to give the editor an icon.
  const iconPath = path.join(state.iconsFolder, `dot-${rgb.join('-')}-${filled ? 'filled' : 'hollow'}.svg`);
  writeFileSync(iconPath, svg, 'utf8');
  return vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${opacity})`,
    overviewRulerColor: filled ? solid : `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.5)`,
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    gutterIconPath: vscode.Uri.file(iconPath),
    gutterIconSize: 'contain',
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
}

// "custom" uses the Custom Color setting; a hex code typed straight into Color also works.
function resolveColor(config: vscode.WorkspaceConfiguration): string {
  const choice = config.get<string>('color', 'violet');
  if (choice === 'custom') {
    return config.get<string>('customColor', defaultColor);
  }
  if (choice.startsWith('#')) {
    return choice;
  }
  return presetColors[choice] ?? defaultColor;
}

export function parseHexColor(value: string): [number, number, number] | undefined {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value.trim());
  if (!match) {
    return undefined;
  }
  let hex = match[1];
  if (hex.length === 3) {
    hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
  }
  return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
}

// window.visibleTextEditors includes both sides of an open diff; the right side is a file: editor.
export function drawAll(): void {
  for (const editor of vscode.window.visibleTextEditors) {
    drawEditor(editor);
  }
}

function drawEditor(editor: vscode.TextEditor): void {
  if (!state.decorationTypes) {
    return;
  }
  const direct: vscode.Range[] = [];
  const indirect: vscode.Range[] = [];
  const lines = editor.document.uri.scheme === 'file' ? state.marks.get(editor.document.uri.fsPath) : undefined;
  if (lines) {
    for (const [line, reasons] of lines) {
      if (line >= editor.document.lineCount) {
        continue;
      }
      const range = editor.document.lineAt(line).range;
      if (lineDepth(reasons) <= 1) {
        direct.push(range);
      } else {
        indirect.push(range);
      }
    }
  }
  editor.setDecorations(state.decorationTypes.direct, direct);
  editor.setDecorations(state.decorationTypes.indirect, indirect);
}

export function clearAll(): void {
  if (!state.decorationTypes) {
    return;
  }
  for (const editor of vscode.window.visibleTextEditors) {
    editor.setDecorations(state.decorationTypes.direct, []);
    editor.setDecorations(state.decorationTypes.indirect, []);
  }
}

export function disposeDecorationTypes(): void {
  state.decorationTypes?.direct.dispose();
  state.decorationTypes?.indirect.dispose();
  state.decorationTypes = undefined;
}

export interface MarkCounts {
  direct: number;
  indirect: number;
}

export function countMarkedLines(): MarkCounts {
  const counts: MarkCounts = { direct: 0, indirect: 0 };
  for (const lines of state.marks.values()) {
    for (const reasons of lines.values()) {
      if (lineDepth(reasons) <= 1) {
        counts.direct += 1;
      } else {
        counts.indirect += 1;
      }
    }
  }
  return counts;
}

export const hoverProvider: vscode.HoverProvider = { provideHover };

function provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
  const reasons = state.ownHoverOff ? undefined : state.marks.get(document.uri.fsPath)?.get(position.line);
  if (!reasons || reasons.length === 0) {
    return undefined;
  }
  const text = new vscode.MarkdownString();
  text.isTrusted = { enabledCommands: ['changedReferences.openDiff'] };
  text.appendMarkdown('**Changed References**\n\n');
  for (const reason of [...reasons].sort(compareByDepth)) {
    text.appendMarkdown(`${describe(reason)}\n\n`);
  }
  return new vscode.Hover(text, document.lineAt(position.line).range);
}

function compareByDepth(left: Reason, right: Reason): number {
  return left.depth - right.depth;
}

function describe(reason: Reason): string {
  const origin = reason.origin;
  const diffLink = openLink('Open diff', origin.filePath, origin.line, origin.removed);
  const file = `\`${origin.relativePath}\``;
  const what = origin.removed
    ? `which was removed from ${file} in uncommitted changes (matched by name)`
    : `which has uncommitted changes in ${file}`;
  if (reason.depth <= 1) {
    return `Uses \`${origin.name}\`, ${what} — ${diffLink}`;
  }
  const chain = reason.chain.map(quote).join(' → ');
  const goLink = openLink(`Go to \`${reason.usedName}\``, reason.usedFilePath, reason.usedLine, false);
  return `Uses ${chain}, ${what} (${reason.depth} steps away) — ${goLink} · ${diffLink}`;
}

function quote(name: string): string {
  return `\`${name}\``;
}

function openLink(label: string, filePath: string, line: number, removed: boolean): string {
  const args = encodeURIComponent(JSON.stringify([{ path: filePath, line, removed }]));
  return `[${label}](command:changedReferences.openDiff?${args})`;
}

export interface OpenDiffArgs {
  path: string;
  line: number;
  removed: boolean;
}

// Opens the file's diff if it has uncommitted changes, otherwise the file itself, at the line.
export async function openDiff(args: OpenDiffArgs): Promise<void> {
  const fileUri = vscode.Uri.file(args.path);
  const file = state.filesByPath.get(args.path);
  const selection = new vscode.Range(args.line, 0, args.line, 0);
  if (!file || file.status === 'untracked' || file.status === 'added') {
    await vscode.window.showTextDocument(fileUri, { selection });
    return;
  }
  const baseUri = toGitUri(fileUri, file.base);
  if (file.status === 'deleted') {
    await vscode.window.showTextDocument(baseUri, { selection });
    return;
  }
  await vscode.commands.executeCommand(
    'vscode.diff',
    baseUri,
    fileUri,
    `${path.basename(args.path)} (HEAD ↔ Working Tree)`,
    args.removed ? {} : { selection },
  );
}

function toGitUri(uri: vscode.Uri, ref: string): vscode.Uri {
  if (state.gitApi) {
    return state.gitApi.toGitUri(uri, ref);
  }
  return uri.with({ scheme: 'git', path: uri.path, query: JSON.stringify({ path: uri.fsPath, ref }) });
}
