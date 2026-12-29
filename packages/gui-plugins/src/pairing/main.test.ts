import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { BuiltinMainContext } from "@opencode/plugin/gui/builtin"
import type { IpcImpl, Log } from "@opencode/plugin/gui/main"
import { Pairing } from "./contract"
import setup from "./main"

type Methods = IpcImpl<typeof Pairing.spec>

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "pairing-"))
  const file = path.join(directory, "calls")
  const controller = new AbortController()
  const caller = { window: 1, signal: controller.signal }
  const errors: object[] = []
  const log: Log = { write: (level, message, data) => errors.push({ level, message, data }) }

  const command = (name: string) => [
    process.execPath,
    "-e",
    `require("node:fs").appendFileSync(${JSON.stringify(file)}, process.argv.slice(1).join(" ") + "\\n"); console.log("true")`,
    "--",
    name,
  ]

  const provided = Promise.withResolvers<Methods>()
  const resolved = Promise.withResolvers<readonly string[]>()

  const host = {
    signal: controller.signal,
    cli: { command: command("bundled") },
    storage: { store: () => ({ value: false }) },
    log,
    onCleanup: (cleanup: () => void) => controller.signal.addEventListener("abort", cleanup, { once: true }),
    resolveServiceCommand: (signal: AbortSignal) => {
      signal.addEventListener("abort", () => resolved.reject(signal.reason), { once: true })

      return resolved.promise
    },
    provide: (token: typeof Pairing, methods: Methods) => {
      expect(token).toBe(Pairing)
      provided.resolve(methods)
    },
  }

  const context: Pick<BuiltinMainContext, "signal" | "log" | "onCleanup" | "resolveServiceCommand"> = host
  // SAFETY: pairing only uses these members and the fixture's CLI, storage and IPC provider.
  await setup(context as BuiltinMainContext)
  const methods = await provided.promise

  return {
    errors,
    resolved,
    staged: command("staged"),
    read: () => methods.remote(undefined, caller),
    set: (enabled: boolean) => methods.setRemote(enabled, caller),
    abort: () => controller.abort(),
    calls: async () => ((await Bun.file(file).exists()) ? (await Bun.file(file).text()).trim().split("\n") : []),
    async [Symbol.asyncDispose]() {
      controller.abort()
      await rm(directory, { recursive: true, force: true })
    },
  }
}

test.each([true, false])("setRemote(%p) runs both staged commands before a queued bundled read", async (enabled) => {
  await using app = await fixture()
  const change = app.set(enabled)
  const read = app.read()
  app.resolved.resolve(app.staged)
  await change
  expect(await read).toBe(true)
  expect(await app.calls()).toEqual([
    `staged service set remote ${enabled}`,
    "staged service start",
    "bundled service get remote",
  ])
})

test("failed staging logs the underlying error and runs only the next read", async () => {
  await using app = await fixture()
  const change = app.set(true)
  const read = app.read()
  app.resolved.reject(new Error("wrapper", { cause: new Error("copy denied") }))
  await expect(change).rejects.toThrow("wrapper")
  expect(await read).toBe(true)
  expect(await app.calls()).toEqual(["bundled service get remote"])
  expect(app.errors).toMatchObject([
    { level: "error", data: { name: "Error", error: "wrapper", cause: "copy denied" } },
  ])
})

test("plugin disposal cancels resolution without running commands or logging a failure", async () => {
  await using app = await fixture()
  const change = app.set(true)
  app.abort()
  await expect(change).rejects.toThrow("Pairing stopped")
  expect(await app.calls()).toEqual([])
  expect(app.errors).toEqual([])
})
