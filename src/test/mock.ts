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

const handlers = new Map<string, Handler>([["vscode.changes", showChanges as Handler]]);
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

/**
 * Show a message, whose button is the next answer if it has one
 */
async function showMessage(message: string, ...buttons: string[]): Promise<string | undefined> {
  messages.push(message);
  return buttons.length > 0 ? choose(buttons, await getAnswer()) : undefined;
}

type Answer = string | undefined;

/**
 * Texts typed in the next selection lists and input boxes, and the next buttons, undefined for Escape. A function runs
 * while the question is open and returns the answer.
 */
export const answers: (Answer | (() => Answer | Promise<Answer>))[] = [];

async function getAnswer(): Promise<Answer> {
  const answer = answers.shift();
  return typeof answer === "function" ? answer() : answer;
}

/**
 * Labels in every selection list shown
 */
export const lists: string[][] = [];

/**
 * Options of every selection list and input box shown
 */
export const questions: (vscode.QuickPickOptions | vscode.InputBoxOptions | undefined)[] = [];

/**
 * Choose the item whose label is the next answer, or whose description contains it if the list searches there
 */
async function showQuickPick<T extends vscode.QuickPickItem | string>(
  items: T[],
  options?: vscode.QuickPickOptions
): Promise<T | undefined> {
  lists.push(items.map(item => typeof item === "string" ? item : item.label));
  questions.push(options);
  return choose(items, await getAnswer(), options?.matchOnDescription);
}

function choose<T extends vscode.QuickPickItem | string>(
  items: T[],
  answer: Answer,
  matchOnDescription = false
): T | undefined {
  if (answer === undefined) {
    return undefined;
  }
  const chosen = items.find(item => {
    const { label, description }: vscode.QuickPickItem = typeof item === "string" ? { label: item } : item;
    return label === answer || (matchOnDescription && description?.includes(answer));
  });
  if (chosen === undefined) {
    throw new Error(`"${answer}" is not in the list`);
  }
  return chosen;
}

type Resource = [uri: vscode.Uri, original?: vscode.Uri, modified?: vscode.Uri];

/**
 * Every editor with several changes: its title, its files, and the text on both sides of each
 */
export const previews: { title: string; resources: Resource[]; texts: (string | undefined)[][] }[] = [];

async function showChanges(title: string, resources: Resource[]): Promise<void> {
  const texts = await Promise.all(resources.map(([, ...sides]) =>
    Promise.all(sides.map(async side => side && (await loadDocument(side)).getText()))
  ));
  previews.push({ title, resources, texts });
  // VS Code: without new and deleted files
  const textDiffs = resources.flatMap(([, original, modified]) => original && modified ? [{ original, modified }] : []);
  tabs.push({ label: `${title} (${resources.length} files)`, input: { textDiffs } } as unknown as vscode.Tab);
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

class MockUri {
  constructor(readonly scheme: string, readonly path: string, readonly query: string, readonly fsPath: string) {}

  with({ scheme, query }: { scheme: string; query: string }): MockUri {
    return new MockUri(scheme, this.path, query, this.fsPath);
  }

  toString(): string {
    return `${this.scheme}:${this.path}?${this.query}`;
  }
}

export function createUri(scheme: string, file: string, query = ""): vscode.Uri {
  // VS Code: drive letter in lower case
  const fsPath = file.replace(/^[A-Z]:/, drive => drive.toLowerCase());
  const uri = new MockUri(scheme, file.split(path.sep).join("/").replace(/^\/?/, "/"), query, fsPath);
  return uri as unknown as vscode.Uri;
}

export class Range {
  readonly start: vscode.Position;
  readonly end: vscode.Position;

  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
    this.start = { line: startLine, character: startCharacter } as vscode.Position;
    this.end = { line: endLine, character: endCharacter } as vscode.Position;
  }
}

interface CreateOptions {
  contents?: Uint8Array;
  ignoreIfExists?: boolean;
}

type Edit =
  | { kind: "create"; file: string } & CreateOptions
  | { kind: "delete"; file: string }
  | { kind: "rename"; file: string; from: string }
  | { kind: "replace"; file: string; range: Range; text: string };

export class WorkspaceEdit {
  readonly edits: Edit[] = [];

  createFile({ fsPath }: vscode.Uri, options: CreateOptions): void {
    this.edits.push({ kind: "create", file: fsPath, ...options });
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
 * Apply one edit: files change on the disk, texts only in memory. As in VS Code, it fails if a new file exists already,
 * or if the text is not the version that the extension knows.
 */
async function applyEdit(edit: Edit, version?: number): Promise<void> {
  const { file } = edit;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  switch (edit.kind) {
    case "create":
      if (edit.ignoreIfExists && fs.existsSync(file)) {
        return;
      }
      return fs.writeFileSync(file, edit.contents ?? "", { flag: "wx" });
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
      const document = await loadDocument(Uri.file(file));
      if (version !== undefined && document.version !== version) {
        throw new Error(`${file} has changed in the meantime`);
      }
      return document.replace(edit.range, edit.text);
    }
  }
}

function getOffset(text: string, { line, character }: vscode.Position): number {
  return text.split(/(?<=\n)/).slice(0, line).join("").length + character;
}

/**
 * Open document. Changes stay in memory until it is saved.
 */
class Document {
  version = 1;

  constructor(
    readonly uri: vscode.Uri,
    readonly languageId: string,
    private text: string,
    public isDirty: boolean
  ) {}

  getText(range?: Pick<vscode.Range, "start" | "end">): string {
    return range ? this.text.slice(getOffset(this.text, range.start), getOffset(this.text, range.end)) : this.text;
  }

  /**
   * Set the whole text. Only another text gives a new version.
   */
  setText(text: string): void {
    if (text !== this.text) {
      this.text = text;
      this.version++;
    }
  }

  replace({ start, end }: Range, text: string): void {
    const old = this.text;
    const newText = old.includes("\r\n") ? text.replace(/\n/g, "\r\n") : text;
    this.setText(old.slice(0, getOffset(old, start)) + newText + old.slice(getOffset(old, end)));
    this.isDirty ||= this.text !== old;
  }

  async save(): Promise<boolean> {
    fs.writeFileSync(this.uri.fsPath, this.text);
    this.isDirty = false;
    return true;
  }
}

export function createDocument(uri: vscode.Uri, languageId: string, text: string, isDirty = false): Document {
  return new Document(uri, languageId, text, isDirty);
}

function findDocument({ scheme, query, fsPath }: vscode.Uri): Document | undefined {
  return workspace.textDocuments.find(({ uri }) =>
    uri.scheme === scheme && uri.query === query && !path.relative(uri.fsPath, fsPath)
  );
}

/**
 * Document of a URI, with the current text unless it has unsaved changes
 */
async function loadDocument(uri: vscode.Uri): Promise<Document> {
  const known = findDocument(uri);
  if (known?.isDirty) {
    return known;
  }
  const provider = providers.get(uri.scheme);
  const text = provider ? provider(uri) : await fs.promises.readFile(uri.fsPath, "utf8");
  if (text === undefined) {
    throw new Error(`${uri} has no text`);
  }
  if (known) {
    known.setText(text);
    return known;
  }
  const document = createDocument(uri, "plaintext", text);
  workspace.textDocuments.push(document);
  return document;
}

/**
 * Functions that return the text of a URI, by scheme. Files need none.
 */
export const providers = new Map<string, (uri: vscode.Uri) => string | undefined>();

/**
 * Tabs of the only editor group
 */
export const tabs: vscode.Tab[] = [];

export const window = {
  activeTextEditor: undefined as vscode.TextEditor | undefined,
  tabGroups: {
    activeTabGroup: { tabs } as Partial<vscode.TabGroup>,
    all: [{ tabs }] as Partial<vscode.TabGroup>[],
    async close(closed: vscode.Tab[]): Promise<void> {
      for (const tab of closed) {
        if (!tabs.includes(tab)) {
          throw new Error(`${tab.label} is not open`);
        }
        tabs.splice(tabs.indexOf(tab), 1);
      }
    },
  },
  showInformationMessage: showMessage,
  showWarningMessage: showMessage,
  showErrorMessage: showMessage,
  showQuickPick,
  async showInputBox(options: vscode.InputBoxOptions): Promise<string | undefined> {
    questions.push(options);
    return getAnswer();
  },
  async showTextDocument(document: Document): Promise<void> {
    window.activeTextEditor = { document } as unknown as vscode.TextEditor;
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
  textDocuments: [] as Document[],
  fs: {
    rename: (from: vscode.Uri, to: vscode.Uri): Promise<void> => fs.promises.rename(from.fsPath, to.fsPath),
  },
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
  async openTextDocument(source: vscode.Uri | { content: string; language?: string }): Promise<Document> {
    if ("content" in source) {
      const uri = { scheme: "untitled", path: "Untitled-1", fsPath: "Untitled-1" } as vscode.Uri;
      return createDocument(uri, source.language ?? "plaintext", source.content);
    }
    opened.push(source.fsPath);
    return loadDocument(source);
  },
  registerTextDocumentContentProvider(
    scheme: string,
    provider: { provideTextDocumentContent(uri: vscode.Uri): string | undefined }
  ): vscode.Disposable {
    providers.set(scheme, uri => provider.provideTextDocumentContent(uri));
    return { dispose: () => providers.delete(scheme) };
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
  /**
   * False at the first edit that fails. As in VS Code, those before it stay, and texts are only saved if a refactoring
   * touches several files.
   */
  async applyEdit({ edits }: WorkspaceEdit, metadata?: vscode.WorkspaceEditMetadata): Promise<boolean> {
    const isCreated = (file: string) => edits.some(edit => edit.kind === "create" && edit.file === file);
    const versions = edits.map(({ file }) => isCreated(file) ? undefined : findDocument(Uri.file(file))?.version);
    try {
      for (const [i, edit] of edits.entries()) {
        await applyEdit(edit, versions[i]);
      }
    } catch {
      return false;
    }

    const files = edits.flatMap(edit => edit.kind === "rename" ? [edit.from, edit.file] : [edit.file]);
    if (metadata?.isRefactoring && files.length > 1 && (settings["files.refactoring.autoSave"]?.default ?? true)) {
      const unsaved = workspace.textDocuments.filter(({ uri, isDirty }) => isDirty && files.includes(uri.fsPath));
      await Promise.all(unsaved.map(document => document.save()));
    }
    return true;
  },
};
