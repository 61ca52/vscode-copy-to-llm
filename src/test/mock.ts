/**
 * Replacement for the "vscode" module, so that the extension runs in plain Node.
 * It offers only what the extension uses. Import it before the extension.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import Module = require("module");
import type * as vscode from "vscode";

const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = (request, ...rest) => request === "vscode" ? exports : load(request, ...rest);

type Handler = (...args: unknown[]) => unknown;

const handlers = new Map<string, Handler>();
let clipboard = "";
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"));
const settings = manifest.contributes.configuration.properties;

/**
 * Every message shown, whether information, warning or error
 */
export const messages: string[] = [];

async function showMessage(message: string): Promise<void> {
  messages.push(message);
}

/**
 * Texts typed in the next selection lists, undefined for Escape
 */
export const answers: (string | undefined)[] = [];

/**
 * Labels in every selection list shown
 */
export const lists: string[][] = [];

/**
 * Choose the item whose label is the next answer, or whose description contains it if the list searches there
 */
async function showQuickPick<T extends vscode.QuickPickItem>(
  items: T[],
  options?: vscode.QuickPickOptions
): Promise<T | undefined> {
  lists.push(items.map(({ label }) => label));
  const answer = answers.shift();
  if (answer === undefined) {
    return undefined;
  }
  const item = items.find(({ label, description }) =>
    label === answer || (options?.matchOnDescription && description?.includes(answer))
  );
  if (!item) {
    throw new Error(`"${answer}" is not in the list`);
  }
  return item;
}

export const commands = {
  registerCommand(name: string, handler: Handler): vscode.Disposable {
    handlers.set(name, handler);
    return { dispose: () => handlers.delete(name) };
  },
  async executeCommand(name: string, ...args: unknown[]): Promise<unknown> {
    const handler = handlers.get(name);
    if (!handler) {
      throw new Error(`command '${name}' not found`);
    }
    return handler(...args);
  },
};

export const env = {
  clipboard: {
    readText: async (): Promise<string> => clipboard,
    writeText: async (text: string): Promise<void> => {
      clipboard = text;
    },
  },
};

/**
 * Repositories that the Git extension has open
 */
export const repositories: { rootUri: vscode.Uri }[] = [];

export const extensions = {
  getExtension: (): Pick<vscode.Extension<unknown>, "activate"> => ({
    // Without "git": Git from PATH
    activate: async () => ({ getAPI: () => ({ repositories }) }),
  }),
};

export const Uri = {
  file: (file: string): vscode.Uri => createUri("file", file),
  parse: (value: string): vscode.Uri => createUri("file", fileURLToPath(value)),
};

export function createUri(scheme: string, file: string, query = ""): vscode.Uri {
  // VS Code: drive letter in lower case
  const fsPath = file.replace(/^[A-Z]:/, drive => drive.toLowerCase());
  return { scheme, path: file.split(path.sep).join("/").replace(/^\/?/, "/"), query, fsPath } as vscode.Uri;
}

/**
 * Functions that return the text of a URI, by scheme. Files need none.
 */
export const providers = new Map<string, (uri: vscode.Uri) => string>();

export const window = {
  activeTextEditor: undefined as vscode.TextEditor | undefined,
  tabGroups: {
    activeTabGroup: {} as Partial<vscode.TabGroup>,
    all: [] as Partial<vscode.TabGroup>[],
  },
  showInformationMessage: showMessage,
  showWarningMessage: showMessage,
  showErrorMessage: showMessage,
  showQuickPick,
  async showTextDocument(document: vscode.TextDocument): Promise<void> {
    window.activeTextEditor = { document } as vscode.TextEditor;
  },
};

export const workspace = {
  workspaceFolders: [] as vscode.WorkspaceFolder[],
  textDocuments: [] as vscode.TextDocument[],
  getConfiguration: (section: string): Pick<vscode.WorkspaceConfiguration, "get"> => ({
    get: (name: string, fallback?: unknown) => settings[`${section}.${name}`]?.default ?? fallback,
  }),
  getWorkspaceFolder(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
    return workspace.workspaceFolders
      .filter(folder => (uri.fsPath + path.sep).startsWith(folder.uri.fsPath + path.sep))
      // Nested folders: innermost
      .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];
  },
  asRelativePath(file: string | vscode.Uri): string {
    const uri = typeof file === "string" ? Uri.file(file) : file;
    const folder = workspace.getWorkspaceFolder(uri);
    if (!folder) {
      return uri.fsPath;
    }
    const relative = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join("/");
    return workspace.workspaceFolders.length > 1 ? `${folder.name}/${relative}` : relative;
  },
  async openTextDocument(source: vscode.Uri | { content: string; language: string }): Promise<vscode.TextDocument> {
    if ("content" in source) {
      const uri = { scheme: "untitled", path: "Untitled-1", fsPath: "Untitled-1" } as vscode.Uri;
      return createDocument(uri, source.language, source.content);
    }
    const text = providers.get(source.scheme)?.(source) ?? await fs.promises.readFile(source.fsPath, "utf8");
    return createDocument(source, "plaintext", text);
  },
};

export function createDocument(uri: vscode.Uri, languageId: string, text: string): vscode.TextDocument {
  const lines = text.split(/(?<=\n)/);
  const offset = ({ line, character }: vscode.Position) => lines.slice(0, line).join("").length + character;
  return {
    uri,
    languageId,
    isDirty: false,
    getText: (range?: vscode.Range) => range ? text.slice(offset(range.start), offset(range.end)) : text,
  } as vscode.TextDocument;
}
