import { expect, test } from "bun:test"
import { WebSocket } from "ws"
import { createBridge } from "../src/bridge"
import { terminalCommand, versionCommand } from "../src/cli"

test("Windows npm shims launch through cmd while native executables launch directly", () => {
  const shim = terminalCommand("C:\\Program Files\\Jolli\\jollicode.cmd", "win32")
  expect(shim.shellPath.toLowerCase()).toMatch(/cmd\.exe$/)
  expect(shim.shellArgs).toBe('/d /s /c ""C:\\Program Files\\Jolli\\jollicode.cmd""')
  expect(versionCommand("C:\\Program Files\\Jolli\\jollicode.cmd", "win32")).toEqual({
    binary: shim.shellPath,
    args: ["/d", "/s", "/c", '""C:\\Program Files\\Jolli\\jollicode.cmd" --version"'],
    options: { timeout: 10_000, windowsVerbatimArguments: true },
  })
  expect(versionCommand("C:\\Jolli\\jollicode.exe", "win32").options.windowsVerbatimArguments).toBe(false)
  expect(terminalCommand("C:\\Jolli\\jollicode.exe", "win32")).toEqual({
    shellPath: "C:\\Jolli\\jollicode.exe",
    shellArgs: [],
  })
  expect(() => terminalCommand("C:\\%UNTRUSTED%\\jollicode.cmd", "win32")).toThrow("Unsupported characters")
})

function next(socket: WebSocket) {
  return new Promise<string>((resolve) => socket.once("message", (data) => resolve(data.toString())))
}

test("terminal editor authentication, readiness queue and file references use the real WebSocket protocol", async () => {
  const bridge = await createBridge()
  try {
    const denied = new WebSocket(`ws://127.0.0.1:${bridge.port}`)
    const rejected = await new Promise<Error>((resolve) => denied.once("error", resolve))
    expect(rejected.message).toContain("403")
    for (const token of ["wrong-length", (bridge.token[0] === "0" ? "1" : "0") + bridge.token.slice(1)]) {
      const denied = new WebSocket(`ws://127.0.0.1:${bridge.port}`, {
        headers: { "x-claude-code-ide-authorization": token },
      })
      const error = await new Promise<Error>((resolve) => denied.once("error", resolve))
      expect(error.message).toContain("403")
    }
    const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}`, {
      headers: { "x-claude-code-ide-authorization": bridge.token },
    })
    const first = { filePath: "/repo/file with spaces.ts", lineStart: 2, lineEnd: 5 }
    for (const index of Array.from({ length: 33 }, (_, index) => index))
      bridge.append({ filePath: `/repo/queued-${index}.ts` })
    bridge.append(first)
    await new Promise<void>((resolve) => socket.once("open", resolve))
    const initialized = next(socket)
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }))
    expect(JSON.parse(await initialized).result.serverInfo.name).toBe("Jolli Code VS Code")
    const queued = new Promise<string[]>((resolve) => {
      const messages: string[] = []
      const collect = (value: Buffer) => {
        messages.push(value.toString())
        if (messages.length !== 32) return
        socket.off("message", collect)
        resolve(messages)
      }
      socket.on("message", collect)
    })
    socket.send(JSON.stringify({ method: "notifications/initialized" }))
    const retained = await queued
    expect(JSON.parse(retained[0]!).params).toEqual({ filePath: "/repo/queued-2.ts" })
    expect(JSON.parse(retained[31]!)).toEqual({ jsonrpc: "2.0", method: "at_mentioned", params: first })
    const appended = next(socket)
    bridge.append({ filePath: "/repo/current.ts" })
    expect(JSON.parse(await appended).params).toEqual({ filePath: "/repo/current.ts" })
    socket.send("{malformed")
    const afterMalformed = next(socket)
    bridge.append(first)
    expect(JSON.parse(await afterMalformed).method).toBe("at_mentioned")
    socket.close()
  } finally {
    bridge.dispose()
  }
})
