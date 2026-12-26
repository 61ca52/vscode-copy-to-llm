/**
 * Replacement for the "vscode" module, so that the extension runs in plain Node.
 * It offers only what the extension uses. Import it before the extension.
 */
import * as fs from "fs";
import { Minimatch } from "minimatch";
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

/**
 * Settings by name, at first those of the extension with their default values
 */
export const settings: Record<string, { default?: unknown } | undefined> = manifest.contributes.configuration.properties;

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
  // VS Code: relative path starts at root of drive
  file: (file: string): vscode.Uri => createUri("file", path.isAbsolute(file) ? file : path.sep + file),
  parse: (value: string): vscode.Uri => createUri("file", fileURLToPath(value)),
};

export function createUri(scheme: string, file: string, query = ""): vscode.Uri {
  // VS Code: drive letter in lower case
  const fsPath = file.replace(/^[A-Z]:/, drive => drive.toLowerCase());
  return { scheme, path: file.split(path.sep).join("/").replace(/^\/?/, "/"), query, fsPath } as vscode.Uri;
}

export class Range {
  readonly start: vscode.Position;
  readonly end: vscode.Position;

  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
    this.start = { line: startLine, character: startCharacter } as vscode.Position;
    this.end = { line: endLine, character: endCharacter } as vscode.Position;
  }
}

type Edit =
  | { kind: "create"; file: string; contents: Uint8Array }
  | { kind: "delete"; file: string }
  | { kind: "rename"; file: string; from: string }
  | { kind: "replace"; file: string; range: Range; text: string };

export class WorkspaceEdit {
  readonly edits: Edit[] = [];

  createFile({ fsPath }: vscode.Uri, { contents }: { contents: Uint8Array }): void {
    this.edits.push({ kind: "create", file: fsPath, contents });
  }

  deleteFile({ fsPath }: vscode.Uri): void {
    this.edits.push({ kind: "delete", file: fsPath });
  }

  renameFile(from: vscode.Uri, { fsPath }: vscode.Uri): void {
    this.edits.push({ kind: "rename", file: fsPath, from: from.fsPath });
  }

  replace({ fsPath }: vscode.Uri, range: Range, text: string): void {
    this.edits.push({ kind: "replace", file: fsPath, range, text });
  }
}

/**
 * Apply one edit on the disk. As in VS Code, it fails if a new file exists already.
 */
function applyEdit(edit: Edit): void {
  const { file } = edit;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  switch (edit.kind) {
    case "create":
      return fs.writeFileSync(file, edit.contents, { flag: "wx" });
    case "delete":
      return fs.unlinkSync(file);
    case "rename":
      if (!fs.existsSync(file)) {
        return fs.renameSync(edit.from, file);
      }
      // Same file, only case changes: VS Code keeps old name without error
      if (fs.realpathSync.native(file) === fs.realpathSync.native(edit.from)) {
        return;
      }
      throw new Error(`${file} exists already`);
    case "replace": {
      const text = fs.readFileSync(file, "utf8");
      const newText = text.includes("\r\n") ? edit.text.replace(/\n/g, "\r\n") : edit.text;
      const [start, end] = [edit.range.start, edit.range.end].map(position => getOffset(text, position));
      return fs.writeFileSync(file, text.slice(0, start) + newText + text.slice(end));
    }
  }
}

function getOffset(text: string, { line, character }: vscode.Position): number {
  return text.split(/(?<=\n)/).slice(0, line).join("").length + character;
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

/**
 * Paths of all files that were opened
 */
export const opened: string[] = [];

/**
 * All files below a folder, also through links
 */
function listFiles(folder: string): string[] {
  // ".git": default of "files.exclude"
  return fs.readdirSync(folder).filter(name => name !== ".git").flatMap(name => {
    const file = path.join(folder, name);
    return fs.statSync(file, { throwIfNoEntry: false })?.isDirectory() ? listFiles(file) : [file];
  });
}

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
    opened.push(source.fsPath);
    const document = workspace.textDocuments.find(({ uri }) => !path.relative(uri.fsPath, source.fsPath));
    if (document) {
      return document;
    }
    const text = providers.get(source.scheme)?.(source) ?? await fs.promises.readFile(source.fsPath, "utf8");
    return createDocument(source, "plaintext", text);
  },
  async findFiles(include: string, exclude: string): Promise<vscode.Uri[]> {
    const [included, excluded] = [include, exclude].map(pattern => new Minimatch(pattern, { dot: true }));
    const files = workspace.workspaceFolders.flatMap(({ uri }) =>
      listFiles(uri.fsPath).filter(file => {
        const name = path.relative(uri.fsPath, file);
        return included.match(name) && !excluded.match(name);
      })
    );
    // VS Code: no fixed order
    return files.reverse().map(Uri.file);
  },
  async applyEdit({ edits }: WorkspaceEdit): Promise<boolean> {
    edits.forEach(applyEdit);
    return true;
  },
};

export function createDocument(uri: vscode.Uri, languageId: string, text: string): vscode.TextDocument {
  return {
    uri,
    languageId,
    isDirty: false,
    getText: (range?: vscode.Range) =>
      range ? text.slice(getOffset(text, range.start), getOffset(text, range.end)) : text,
  } as vscode.TextDocument;
}
