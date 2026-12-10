import assert from "node:assert/strict"
import { commands, extensions, window, workspace, Uri, Selection, type TerminalOptions } from "vscode"
import { WebSocket } from "ws"

export async function run() {
  const extension = extensions.getExtension("Jolli.jollicode")
  assert.ok(extension)
  await extension.activate()
  const root = workspace.workspaceFolders?.[0]
  assert.ok(root)
  const document = await workspace.openTextDocument(Uri.joinPath(root.uri, "file with spaces.ts"))
  await window.showTextDocument(document)
  const opened = new Promise<void>((resolve) => {
    const listener = window.onDidOpenTerminal((terminal) => {
      if (terminal.name !== "Jolli Code") return
      listener.dispose()
      resolve()
    })
  })
  await commands.executeCommand("jollicode.openNewTerminal")
  await opened
  const terminals = window.terminals.filter((terminal) => terminal.name === "Jolli Code")
  assert.equal(terminals.length, 1)
  const terminal = terminals[0]!
  const options = terminal.creationOptions as TerminalOptions
  assert.ok(options.env?.JOLLICODE_EDITOR_PORT)
  assert.ok(options.env.JOLLICODE_EDITOR_AUTH_TOKEN)
  assert.equal(options.env.OPENCODE_CALLER, undefined)
  const socket = new WebSocket(`ws://127.0.0.1:${options.env.JOLLICODE_EDITOR_PORT}`, {
    headers: { "x-claude-code-ide-authorization": options.env.JOLLICODE_EDITOR_AUTH_TOKEN },
  })
  const messages: string[] = []
  const received = new Promise<void>((resolve) =>
    socket.on("message", (data) => {
      const value = JSON.parse(data.toString())
      if (value.id === 1) socket.send(JSON.stringify({ method: "notifications/initialized" }))
      if (value.method === "at_mentioned") {
        messages.push(value.params.filePath)
        resolve()
      }
    }),
  )
  await new Promise<void>((resolve) => socket.on("open", resolve))
  socket.send(JSON.stringify({ id: 1, method: "initialize" }))
  await received
  assert.equal(messages[0], document.uri.fsPath)
  await commands.executeCommand("jollicode.openTerminal")
  assert.equal(window.terminals.filter((terminal) => terminal.name === "Jolli Code").length, 1)
  for (const [selection, start, end] of [
    [new Selection(1, 0, 1, 3), 2, 2],
    [new Selection(0, 0, 2, 0), 1, 2],
    [new Selection(0, 0, 0, 0), undefined, undefined],
  ] as const) {
    const editor = await window.showTextDocument(document)
    editor.selection = selection
    const next = new Promise<string>((resolve) => socket.once("message", (data) => resolve(data.toString())))
    await commands.executeCommand("jollicode.addFilepathToTerminal")
    const mention = JSON.parse(await next).params
    assert.equal(mention.filePath, document.uri.fsPath)
    assert.equal(mention.lineStart, start)
    assert.equal(mention.lineEnd, end)
  }
  socket.close()
  terminal.dispose()
  console.log("Jolli Extension Host: terminal launch, reuse, identity and queued context passed")
}
