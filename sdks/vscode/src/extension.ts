import { commands, window, workspace, Uri, ViewColumn, env, type ExtensionContext, type Terminal } from "vscode"
import { createBridge, type FileMention } from "./bridge"
import { findCli } from "./cli"

const terminalName = "Jolli Code"

export function activate(context: ExtensionContext) {
  const terminals = new Map<Terminal, Awaited<ReturnType<typeof createBridge>>>()
  const currentFile = (): { folder: string; mention: FileMention } | undefined => {
    const editor = window.activeTextEditor
    if (!editor) return
    const folder = workspace.getWorkspaceFolder(editor.document.uri)
    if (!folder || editor.document.isUntitled) return
    const selection = editor.selection
    const last =
      selection.end.line - (selection.end.character === 0 && selection.end.line > selection.start.line ? 1 : 0)
    return {
      folder: folder.uri.fsPath,
      mention: {
        filePath: editor.document.uri.fsPath,
        ...(selection.isEmpty ? {} : { lineStart: selection.start.line + 1, lineEnd: last + 1 }),
      },
    }
  }
  const open = async () => {
    const command = await findCli()
    if (!command) {
      const selected = await window.showErrorMessage(
        "Install the Jolli Code CLI on this extension host, then reopen the terminal.",
        "Installation instructions",
      )
      if (selected) await env.openExternal(Uri.parse("https://jolli.ai/install"))
      return
    }
    const file = currentFile()
    const bridge = await createBridge()
    if (file) bridge.append(file.mention)
    const terminal = window.createTerminal({
      name: terminalName,
      ...command,
      cwd: file?.folder,
      iconPath: {
        light: Uri.file(context.asAbsolutePath("images/button-dark.svg")),
        dark: Uri.file(context.asAbsolutePath("images/button-light.svg")),
      },
      location: { viewColumn: ViewColumn.Beside, preserveFocus: false },
      env: { JOLLICODE_EDITOR_PORT: String(bridge.port), JOLLICODE_EDITOR_AUTH_TOKEN: bridge.token },
    })
    terminals.set(terminal, bridge)
    terminal.show()
  }
  context.subscriptions.push(
    commands.registerCommand("jollicode.openNewTerminal", open),
    commands.registerCommand("jollicode.openTerminal", async () => {
      const existing = [...terminals.keys()].find((terminal) => window.terminals.includes(terminal))
      if (existing) {
        existing.show()
        return
      }
      await open()
    }),
    commands.registerCommand("jollicode.addFilepathToTerminal", () => {
      const file = currentFile()
      const terminal = window.activeTerminal
      if (!file || !terminal) return
      const bridge = terminals.get(terminal)
      if (!bridge) return
      bridge.append(file.mention)
      terminal.show()
    }),
    window.onDidCloseTerminal((terminal) => {
      terminals.get(terminal)?.dispose()
      terminals.delete(terminal)
    }),
    {
      dispose: () => {
        terminals.forEach((bridge) => bridge.dispose())
        terminals.clear()
      },
    },
  )
}

export function deactivate() {}
