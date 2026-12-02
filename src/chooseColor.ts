// The "Choose Colour" command: a quick menu of the preset colours, plus any hex code.

import * as vscode from 'vscode';
import { parseHexColor, presetColors } from './draw';

interface ColorItem extends vscode.QuickPickItem {
  value: string;
}

export async function chooseColor(): Promise<void> {
  const config = vscode.workspace.getConfiguration('changedReferences');
  const current = config.get<string>('color', 'violet');
  const items: ColorItem[] = [];
  for (const [name, hex] of Object.entries(presetColors)) {
    items.push({
      label: name[0].toUpperCase() + name.slice(1),
      description: hex + (current === name ? '  (current)' : ''),
      value: name,
    });
  }
  items.push({
    label: 'Custom…',
    description: current === 'custom' ? `${config.get<string>('customColor')}  (current)` : 'type a hex code',
    value: 'custom',
  });

  const picked = await vscode.window.showQuickPick(items, { title: 'Changed References: colour of the marks' });
  if (!picked) {
    return;
  }
  if (picked.value === 'custom') {
    const hex = await vscode.window.showInputBox({
      title: 'Changed References: custom colour',
      prompt: 'A hex colour, e.g. #A78BFA',
      value: config.get<string>('customColor', '#A78BFA'),
      validateInput: validateHex,
    });
    if (!hex) {
      return;
    }
    await config.update('customColor', hex.trim(), vscode.ConfigurationTarget.Global);
  }
  await config.update('color', picked.value, vscode.ConfigurationTarget.Global);
}

function validateHex(value: string): string | undefined {
  return parseHexColor(value) && !/^#[0-9a-f]{8}$/i.test(value.trim()) ? undefined : 'Use a hex colour such as #A78BFA.';
}
