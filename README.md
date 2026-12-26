# Copy to LLM

<div align="center">

![Copy to LLM Logo](https://raw.githubusercontent.com/TKasperczyk/vscode-copy-to-llm/main/icon.png)

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/Compile-TomaszKasperczyk.copy-to-llm.svg?style=for-the-badge&label=VS%20Code%20Marketplace&logo=visual-studio-code)](https://marketplace.visualstudio.com/items?itemName=Compile-TomaszKasperczyk.copy-to-llm)
[![Downloads](https://img.shields.io/visual-studio-marketplace/d/Compile-TomaszKasperczyk.copy-to-llm.svg?style=for-the-badge)](https://marketplace.visualstudio.com/items?itemName=Compile-TomaszKasperczyk.copy-to-llm)
[![Rating](https://img.shields.io/visual-studio-marketplace/r/Compile-TomaszKasperczyk.copy-to-llm.svg?style=for-the-badge)](https://marketplace.visualstudio.com/items?itemName=Compile-TomaszKasperczyk.copy-to-llm)

Streamline your workflow with LLMs using this powerful VS Code extension!

</div>

<div align="center">

![Presentation GIF](presentation.gif)

</div>

## Overview

"Copy to LLM" is a Visual Studio Code extension designed to simplify the process of collecting and formatting code (or diffs or selections) for use with Large Language Models (LLMs) like ChatGPT. With just a few clicks, you can assemble exactly what you need - full files, directory trees, code snippets, or Git diffs - into a format optimized for prompt input.

## Features

- **Context Menu Integration:** Easily access the extension's functionality by right-clicking on files or folders in the VS Code Explorer.
- **Multi-Select Support:** Copy contents from multiple files and folders simultaneously.
- **Directory Traversal:** Recursively collect files from selected directories.
- **Customizable File Types:** Configure which file extensions to include when processing directories.
- **Formatted Output:** Generate well-structured content with file paths and appropriate code blocks.
- **Clipboard Support:** Quickly copy files, folders, selections and Git diffs to your clipboard.
- **New Document Creation:** Open compiled content in a new VS Code document for easy editing and review.
- **Copy Selection:** Copy one or more highlighted code blocks, each annotated as `file.ts:5-10` and fenced with the proper language ID.
- **Copy Git Diff:** Grab the staged, unstaged or untracked changes of files, folders, groups and repositories in the Source Control view, even in submodules, and format them as a single diff block.

## Installation

1. Open Visual Studio Code
2. Press `Ctrl+P` (or `Cmd+P` on macOS) to open the Quick Open dialog
3. Type `ext install Compile-TomaszKasperczyk.copy-to-llm` and press Enter
4. Click the Install button

Alternatively, you can install the extension from the [Visual Studio Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Compile-TomaszKasperczyk.copy-to-llm).

## Usage

### Copy a Single File
1. Right-click on a file in the Explorer
2. Select "Copy to LLM"
3. A new document will open containing the formatted content of the selected file

### Process Multiple Files or Folders
1. Select multiple files and/or folders in the Explorer (use Ctrl/Cmd+Click for multi-select)
2. Right-click on one of the selected items
3. Choose "Copy to LLM"
4. A new document will open containing the formatted content of all selected items

### Process an Entire Folder
1. Right-click on a folder in the Explorer
2. Select "Copy to LLM"
3. A new document will open with the formatted content of all matching files in the folder and its subfolders

### Copy Selected Text Blocks
1. In any editor, highlight one or more ranges.  
2. Open the Command Palette "Copy Selection to LLM".  
3. Each block is annotated as `file.ts:5-10`, or `relative/path/file.ts:5-10` if `copyToLLM.useRelativePaths` is on, and fenced with its language ID, such as `typescript`.
4. Preview opens (if enabled) and your clipboard contains the combined snippet.

### Copy Git Diff
"Copy Git Diff to LLM" is in the context menu of every item in the Source Control view and copies exactly the changes of that item:

| Item | Copied changes |
| --- | --- |
| File under "Staged Changes" | Only its staged changes |
| File under "Changes" or "Untracked Changes" | Only its unstaged changes; an untracked file as a new file |
| File under "Merge Changes" | Difference to the last commit, with the conflict markers |
| Folder in the tree view, or a whole group | The same for all its files |
| Repository, in the section "Repositories" or in the "..." menu | All staged, unstaged and untracked changes together, including those of initialized submodules |

1. Select one or more items of the same kind. They can belong to different groups, submodules and workspace folders.
2. Right-click one of them and choose "Copy Git Diff to LLM". In the Command Palette, the same command copies all changes of every workspace folder, unless a diff editor is active.
3. Preview opens (if enabled) and your clipboard holds a single ````diff```` block.

The changes of the first workspace folder come first. Above those of a submodule or another repository stands a line with its path, such as `# Submodule: libs/sub`. If a repository has staged and unstaged parts, the lines `# Staged changes` and `# Unstaged changes` separate them. Apply the staged part first.

In a diff editor, the command copies the difference that the editor shows: a commit, two compared branches, a stash, a pull request or a version from the timeline.

1. Open the changes. For a commit, click "Open Changes" next to it in the Source Control Graph.
2. Choose "Copy Git Diff to LLM" in the "..." menu of the editor or in the Command Palette. To copy only one of several files, right-click its text and choose the command there.

In editors of other extensions, new and deleted files can be missing. A message then says how many files were copied.

In the Timeline view, the command copies what the selected entries changed in the file or folder shown there, or in the whole workspace. This needs VS Code 1.143 or newer.

1. Right-click a file or folder in the Explorer and choose "Open Timeline".
2. Select one or more entries, right-click one of them and choose "Copy Git Diff to LLM".

Several changes are copied oldest first, so that they can be applied in this order. If the file was renamed later, the diff shows its name from that time. VS Code lists "Uncommitted Changes" only if the setting `git.timeline.showUncommitted` is on.

### Copy a Commit, Branch or Stash
"Copy Commit, Branch or Stash Diff to LLM" copies one of the following without checking anything out:

| Entry | Copied changes |
| --- | --- |
| Commit | One of the latest 200 commits of the current branch; for a merge commit, the difference to its first parent |
| What another branch changed | All commits of another branch or a tag since it separated from the current branch, as one diff |
| What the current branch changed | All commits of the current branch since it separated from another branch or a tag, as one diff |
| Stash | All changes in a stash, including untracked files; needs Git 2.32 or newer |

1. Start the command from the Command Palette or, in the Source Control view, from the context menu of a repository or its "..." menu in the section "Changes".
2. After a start from the Command Palette, choose the repository of a workspace folder or an initialized submodule. If there is only one, this step is skipped.
3. Choose an entry of the table, then the commit, branch, tag or stash. To find a commit, type a part of its subject, short id, author or age.

### Paste from LLM
"Paste from LLM" applies the diffs and files in the answer of an LLM to your code. The answer can contain both formats that this extension copies, with other text around them:

| Format | Effect |
| --- | --- |
| Diff in a `diff` block, as from "Copy Git Diff to LLM" | Changes, creates, deletes or renames files |
| Path of a file with its whole content in a block below, as from "Copy to LLM" | Replaces or creates the file |

[Example Output](#example-output) shows both.

1. Copy the answer.
2. Press `Ctrl+K Ctrl+V` (`Cmd+K Cmd+V` on macOS) or choose "Paste from LLM" in one of these menus:
   - Context menu of an editor, or of a file or folder in the Explorer
   - Source Control view: context menu of a repository, or its "..." menu in the section "Changes"
   - Command Palette
3. If several files match a path, choose one. A new file whose path has no folder goes into the folder that you right-clicked; otherwise, enter its path.
4. Check the changes in the preview and choose "Apply". To skip the preview and this question, turn off the setting `copyToLLM.confirmPaste`.

If one part does not fit, for example because the code has changed since you copied it, nothing is applied and a message names the file.

To undo a paste, press `Ctrl+Z` (`Cmd+Z` on macOS) in a file that it changed, created or renamed. This takes back all its changes at once, including deleted files. Then save the files. If the paste only deleted files, restore them from the recycle bin or with Git.

### Keyboard shortcut

To start "Copy to LLM" with a key, run **Preferences: Open Keyboard Shortcuts (JSON)** from the Command Palette and add a binding to `keybindings.json`:

```json
[
  {
    "key": "shift+alt+l",
    "command": "extension.copyToLLM"
  }
]
```

If the Explorer has the focus, the key copies the selected files and folders; otherwise, it copies the file in the active editor.

## Configuration

You can customize the extension behavior via **Settings** -> **Extensions** -> **Copy to LLM**.

> WARN **Important:** When copying an entire folder, **only files that match the configured extensions will be included**.
> Files with extensions not listed in your settings will be skipped and **won't appear in the generated document**.

### Available Settings

| Name                         | JSON Setting                   | Type         | Default                                                | Description                                                                           |
| ---------------------------- | ------------------------------ | ------------ | ------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| **Extensions**         | `copyToLLM.extensions`       | `string[]` | Common source code, web, configuration, data and text files, listed in [package.json](package.json) | File extensions (`.ts`) or complete file names (`Dockerfile`) to include when copying directories. Case is ignored. `.env` files are left out unless you add `.env`, because they often hold passwords and keys. Your own list replaces the default completely. |
| **Use Relative Paths** | `copyToLLM.useRelativePaths` | `boolean`  | `false`                                              | Always accompany the file name with the directory in which it is located within the project. |
| **Show Preview**       | `copyToLLM.showPreview`      | `boolean`  | `true`                                                                                    | If `false`, skip opening a Markdown preview editor after copying.           |
| **Confirm Paste**      | `copyToLLM.confirmPaste`     | `boolean`  | `true`                                                                                    | If `false`, "Paste from LLM" applies the changes without a preview and a question. |
| **Ignore**             | `copyToLLM.ignore`           | `string[]` | `["**/node_modules", "**/.git"]`                     | Glob patterns for files and folders to leave out when copying folders. A pattern without a slash matches at any depth, as in `.gitignore`; a slash at the end has no effect. Your own list replaces the default completely. Example: `["**/node_modules", "**/.git", "*.md"]` also leaves out all Markdown files. |

### JSON Configuration Example

```json
{
  "copyToLLM.extensions": [
    ".ts",
    ".tsx",
    ".mjs",
    ".ex",
    ".heex",
    ".svelte",
    ".cs"
  ],
  "copyToLLM.useRelativePaths": true,
  "copyToLLM.showPreview": false
}
```

## Example Output

> **With default settings**:
````
utils/math.ts:
```
export const add = (a: number, b: number): number => a + b;
```

Button.tsx:
```
import React from 'react';

const Button = ({ label, onClick }) => (
  <button onClick={onClick}>{label}</button>
);

export default Button;
```

helpers.ts:
```
export const capitalizeString = (str: string): string => {
  return str.charAt(0).toUpperCase() + str.slice(1);
};
```
````
This format makes it easy to understand the structure of your code when sharing it with an LLM.

By default, a file from a copied folder is labelled `<folder>/<path>:`, like `utils/math.ts:` above, and a single file only with its name.

> **Copying selection**, with `copyToLLM.useRelativePaths` on:

````markdown
src/extension.ts:531-534
```typescript
  const document = await vscode.workspace.openTextDocument({
    content: content,
    language: "markdown",
  });
```
````

> **Copying a Git diff**:

````markdown
```diff
diff --git a/src/index.ts b/src/index.ts
index abc123..def456 100644
--- a/src/index.ts
+++ b/src/index.ts
@@ -10,7 +10,9 @@ import { foo } from './foo';

 function main() {
-  console.log('Hello');
+  console.log('Hello, world!');
+  // Added greeting
 }
```
````

## Contributing

Contributions are welcome! If you'd like to contribute to this project, please follow these steps:

1. Fork the repository
2. Create a new branch for your feature or bug fix
3. Make your changes and commit them with a clear commit message
4. Push your changes to your fork
5. Create a pull request to the main repository

Please ensure your code adheres to the existing style and includes appropriate tests.

`npm test` compiles the code, runs the linter and then the tests. It needs Node.js 22 or newer.

## License

This project is licensed under the MIT License. See the [LICENSE](LICENSE) file for details.

## Support

If you encounter any issues or have suggestions for improvements, please [open an issue](https://github.com/TKasperczyk/vscode-copy-to-llm/issues) on our GitHub repository.

## Acknowledgements

Special thanks to all the contributors and users who have helped improve this extension. Your feedback and support are greatly appreciated!

<div align="center">
  Made with by developers, for developers
</div>