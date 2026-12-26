/**
 * Command "Paste from LLM": applies the diffs and files in the clipboard after a preview and a question
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { parse } from "./parse";
import { Change, Plan, planPaste, toWorkspaceEdit } from "./paste";

const TITLE = "Paste from LLM";

/**
 * Argument of the command: file, folder or document, or a repository of the Source Control view
 */
interface PasteItem {
  fsPath?: string;
  // Repository
  rootUri?: vscode.Uri;
}

/**
 * What to tell the user at the end, nothing after "Cancel"
 */
interface Outcome {
  errors?: string[];
  warning?: string;
  message?: string;
}

/**
 * Paste the clipboard. A key and the Command Palette pass no argument: the target is then the active document.
 */
export async function pasteFromLLM(item?: PasteItem): Promise<void> {
  // Empty space in Explorer, several workspace folders: item without path
  const target = [item?.rootUri, item as vscode.Uri | undefined, vscode.window.activeTextEditor?.document.uri]
    .find(uri => uri?.fsPath);
  const { errors = [], warning, message } = await paste(target);
  if (errors.length > 0) {
    await showErrors(errors);
  } else if (warning) {
    vscode.window.showWarningMessage(warning);
  } else if (message) {
    vscode.window.showInformationMessage(message);
  }
}

async function showErrors(errors: string[]): Promise<void> {
  const [first, ...others] = errors;
  if (others.length === 0) {
    vscode.window.showErrorMessage(first);
    return;
  }
  if (await vscode.window.showErrorMessage(`${first} Other errors: ${others.length}.`, "Show all")) {
    const document = await vscode.workspace.openTextDocument({ content: errors.join("\n") });
    await vscode.window.showTextDocument(document);
  }
}

async function paste(target?: vscode.Uri): Promise<Outcome> {
  const ops = parse(await vscode.env.clipboard.readText());
  if (ops.length === 0) {
    return { warning: "The clipboard contains no diff and no file to paste." };
  }

  // By label, in order of questions: two blocks can have same label
  const answers = new Map<string, vscode.Uri[]>();
  const plan = await planPaste(ops, target, async (label, options) => {
    const uri = await askForFile(label, options);
    if (uri) {
      answers.set(label, [...answers.get(label) ?? [], uri]);
    }
    return uri;
  });
  const { changes, ignored, errors } = plan;
  const needsAnswer = vscode.workspace.getConfiguration("copyToLLM").get<boolean>("confirmPaste", true);
  if (!needsAnswer || errors.length > 0 || changes.length === 0) {
    return applyPlan(plan);
  }

  return withPreview(changes, async () => {
    const answer = await vscode.window.showQuickPick(["Apply", "Cancel"], {
      ignoreFocusOut: true,
      title: `${TITLE}: ${countChanges(changes)}`,
      placeHolder: ignored.length > 0 ? describeIgnored(ignored) : undefined,
    });
    if (answer !== "Apply") {
      return {};
    }
    // Files can have changed during preview, new question possible
    return applyPlan(await planPaste(ops, target, async (label, options) =>
      answers.get(label)?.shift() ?? askForFile(label, options)
    ));
  });
}

/**
 * Let the user choose one of several files or, without options, enter the path of a new file
 */
async function askForFile(label: string, options: vscode.Uri[]): Promise<vscode.Uri | undefined> {
  if (options.length > 0) {
    const items = options.map(uri => ({ label: vscode.workspace.asRelativePath(uri), uri }));
    return (await vscode.window.showQuickPick(items, { placeHolder: `Choose the file for ${label}` }))?.uri;
  }

  const active = vscode.window.activeTextEditor?.document.uri.fsPath ?? "";
  // Not absolute: never saved document
  const folder = path.isAbsolute(active)
    ? path.dirname(active)
    : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  const file = await vscode.window.showInputBox({
    prompt: `Enter the path of the new file ${label}`,
    value: path.join(folder, label),
  });
  return file ? vscode.Uri.file(path.resolve(folder, file)) : undefined;
}

/**
 * Apply a plan, unless it has errors or no changes
 */
async function applyPlan(plan: Plan): Promise<Outcome> {
  const { changes, present, ignored, errors } = plan;
  if (errors.length > 0) {
    return { errors };
  }
  if (changes.length === 0) {
    return present.length > 0
      ? { message: "Nothing to do. The files already contain these changes." }
      : { warning: describeIgnored(ignored) };
  }

  const document = await findDocumentToSave(changes);
  if (!await vscode.workspace.applyEdit(toWorkspaceEdit(plan), { isRefactoring: true })) {
    return { errors: ["VS Code could not apply the changes."] };
  }
  await document?.save();
  for (const { uri, from } of changes) {
    // Old name still there: only case differs, edit ignores that
    if (from && fs.existsSync(from.fsPath)) {
      await vscode.workspace.fs.rename(from, uri);
    }
  }
  return { message: `Pasted: ${countChanges(changes)}.` };
}

/**
 * Document of a single changed file, which VS Code leaves unsaved after the edit. Undefined if it had unsaved changes
 * before or the user turned saving off.
 */
async function findDocumentToSave(changes: Change[]): Promise<vscode.TextDocument | undefined> {
  const [{ uri, from, before, after }] = changes;
  // Renamed: counts as two files
  const isSingle = changes.length === 1 && !from && before !== undefined && after !== undefined;
  if (!isSingle || !vscode.workspace.getConfiguration("files").get<boolean>("refactoring.autoSave", true)) {
    return undefined;
  }
  const document = await vscode.workspace.openTextDocument(uri);
  return document.isDirty ? undefined : document;
}

function countChanges(changes: Change[]): string {
  const added = changes.filter(({ before }) => before === undefined).length;
  const deleted = changes.filter(({ after }) => after === undefined).length;
  return `${changes.length - added - deleted} changed, ${added} new, ${deleted} deleted`;
}

function describeIgnored(labels: string[]): string {
  return `No file found for: ${labels.join(", ")}.`;
}

/**
 * Scheme of the new texts in the preview
 */
export const PREVIEW_SCHEME = "copy-to-llm";

const previewTexts = new Map<string, string>();
// In every URI: VS Code keeps a text as long as its URI is open
let previewCount = 0;

export function getPreviewText(uri: vscode.Uri): string | undefined {
  return previewTexts.get(uri.toString());
}

/**
 * Show all changes in one editor while an action runs
 */
async function withPreview<T>(changes: Change[], run: () => Promise<T>): Promise<T> {
  const id = ++previewCount;
  const resources = changes.map(({ uri, from, before, after }) => {
    const original = before === undefined ? undefined : from ?? uri;
    if (after === undefined) {
      return [uri, original, undefined];
    }
    const modified = uri.with({ scheme: PREVIEW_SCHEME, query: String(id) });
    previewTexts.set(modified.toString(), after);
    return [uri, original, modified];
  });
  try {
    await vscode.commands.executeCommand("vscode.changes", TITLE, resources);
    return await run();
  } finally {
    // Command started again meanwhile: later run closes both
    if (id === previewCount) {
      previewTexts.clear();
      await closePreviews();
    }
  }
}

async function closePreviews(): Promise<void> {
  // Not kept from opening: VS Code replaces all Tab objects when an editor group opens or closes
  const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
  await vscode.window.tabGroups.close(tabs.filter(({ label, input }) =>
    // Several files: textDiffs, not in public API
    label.startsWith(TITLE) && Array.isArray((input as { textDiffs?: unknown } | undefined)?.textDiffs)
  ));
}
