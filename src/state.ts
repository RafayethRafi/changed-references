// What the extension knows right now, shared by its parts.

import * as vscode from 'vscode';
import { FileChange } from './git';
import { FileDefinitions } from './definitions';
import { DecorationTypes } from './draw';
import { GitApi } from './gitApi';
import { AffectedPanel } from './panel';
import { Marks, RunCache } from './references';

export const state = {
  output: undefined as unknown as vscode.OutputChannel,
  statusItem: undefined as unknown as vscode.StatusBarItem,
  decorationTypes: undefined as DecorationTypes | undefined,
  oldVersionsFolder: '',
  iconsFolder: '',
  // Where the caches below are saved after each run, and loaded from at start-up.
  savedWorkFile: '',
  gitApi: undefined as GitApi | undefined,
  repositoryListeners: new Map<string, vscode.Disposable>(),

  // The marks drawn now. During a run they are either the previous run's (until it finishes)
  // or, when there were none, the new run's, filled in as they are found.
  marks: new Map() as Marks,
  progressive: false,
  currentProgress: undefined as vscode.Progress<{ message?: string }> | undefined,
  filesByPath: new Map<string, FileChange>(),
  lastSignature: '',
  panel: undefined as unknown as AffectedPanel,

  // Kept between runs so a save only looks up what it can affect (and saved to disk, see savedWork.ts).
  cache: { lookups: new Map(), symbols: new Map() } as RunCache,
  fileDefinitions: new Map<string, FileDefinitions>(),
  lastDiffTexts: new Map<string, string>(),
  lastHeads: '',
  // Files asked before any language support had answered: run again on the next event.
  waitingFiles: new Set<string>(),
  // Languages whose support has answered at least once (it is running).
  answeredLanguages: new Set<string>(),
  // True while the extension asks the editor for hover text itself.
  ownHoverOff: false,

  running: false,
  // A refresh was asked for while one was running: run once more afterwards.
  pending: false,
  pendingForced: false,
  currentForced: false,
};
