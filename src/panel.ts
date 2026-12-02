// The side panel: every marked line, grouped by file, in the Source Control sidebar.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { lineDepth, Reason } from './references';
import { state } from './state';

interface PanelItem {
  filePath: string;
  // undefined for a file row, the line (0-based) for a line row.
  line: number | undefined;
}

export interface AffectedPanel {
  refresh(): void;
}

const changeEmitter = new vscode.EventEmitter<PanelItem | undefined>();
// File text read for the line labels; cleared on each refresh.
const textCache = new Map<string, string[]>();
let view: vscode.TreeView<PanelItem> | undefined;

const provider: vscode.TreeDataProvider<PanelItem> = {
  onDidChangeTreeData: changeEmitter.event,
  getChildren,
  getTreeItem,
};

export function createPanel(): vscode.Disposable[] {
  view = vscode.window.createTreeView('changedReferences.affected', { treeDataProvider: provider });
  return [view, changeEmitter];
}

export const panel: AffectedPanel = { refresh: refreshPanel };

function refreshPanel(): void {
  textCache.clear();
  changeEmitter.fire(undefined);
  if (!view) {
    return;
  }
  let direct = 0;
  let deeper = 0;
  for (const lines of state.marks.values()) {
    for (const reasons of lines.values()) {
      if (lineDepth(reasons) <= 1) {
        direct += 1;
      } else {
        deeper += 1;
      }
    }
  }
  const total = direct + deeper;
  view.badge = total > 0 ? { value: total, tooltip: `${direct} direct, ${deeper} further away` } : undefined;
  view.description = total > 0 ? `${direct} direct, ${deeper} deeper` : undefined;
  view.message = total === 0 && !state.running ? 'No unchanged lines use your uncommitted changes.' : undefined;
}

function getChildren(element?: PanelItem): PanelItem[] {
  if (!element) {
    const files = [...state.marks.keys()].sort(compareByRelativePath);
    const items: PanelItem[] = [];
    for (const filePath of files) {
      items.push({ filePath, line: undefined });
    }
    return items;
  }
  if (element.line !== undefined) {
    return [];
  }
  const lines = [...(state.marks.get(element.filePath)?.keys() ?? [])].sort(compareNumbers);
  const items: PanelItem[] = [];
  for (const line of lines) {
    items.push({ filePath: element.filePath, line });
  }
  return items;
}

function getTreeItem(element: PanelItem): vscode.TreeItem {
  const lines = state.marks.get(element.filePath);
  if (element.line === undefined) {
    let direct = 0;
    let deeper = 0;
    for (const reasons of lines?.values() ?? []) {
      if (lineDepth(reasons) <= 1) {
        direct += 1;
      } else {
        deeper += 1;
      }
    }
    const item = new vscode.TreeItem(vscode.Uri.file(element.filePath), vscode.TreeItemCollapsibleState.Collapsed);
    const relativeFolder = path.dirname(vscode.workspace.asRelativePath(element.filePath));
    item.description = `${relativeFolder === '.' ? '' : relativeFolder + '  '}${direct} direct, ${deeper} deeper`;
    return item;
  }

  const reasons = lines?.get(element.line) ?? [];
  const sorted = [...reasons].sort(compareByDepth);
  const text = lineText(element.filePath, element.line).trim();
  const item = new vscode.TreeItem(`${element.line + 1}  ${text}`, vscode.TreeItemCollapsibleState.None);
  item.description = sorted.length > 0 ? summary(sorted[0]) : '';
  item.tooltip = sorted.map(summary).join('\n');
  item.iconPath = new vscode.ThemeIcon(lineDepth(reasons) <= 1 ? 'circle-filled' : 'circle-outline');
  item.command = {
    command: 'changedReferences.openDiff',
    title: 'Open',
    arguments: [{ path: element.filePath, line: element.line, removed: false }],
  };
  return item;
}

function summary(reason: Reason): string {
  const where = reason.origin.removed
    ? `removed from ${reason.origin.relativePath}`
    : `changed in ${reason.origin.relativePath}`;
  if (reason.depth <= 1) {
    return `uses ${reason.origin.name} (${where})`;
  }
  return `uses ${reason.chain.join(' → ')} (${where}, ${reason.depth} steps)`;
}

function lineText(filePath: string, line: number): string {
  let lines = textCache.get(filePath);
  if (!lines) {
    try {
      lines = fs.readFileSync(filePath, 'utf8').split('\n');
    } catch {
      lines = [];
    }
    textCache.set(filePath, lines);
  }
  return lines[line] ?? '';
}

function compareByRelativePath(left: string, right: string): number {
  return vscode.workspace.asRelativePath(left).localeCompare(vscode.workspace.asRelativePath(right));
}

function compareNumbers(left: number, right: number): number {
  return left - right;
}

function compareByDepth(left: Reason, right: Reason): number {
  return left.depth - right.depth;
}
