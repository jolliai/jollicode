import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { afterEach, describe, expect } from "bun:test"
import { Effect, Exit, Layer } from "effect"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { fileURLToPath, pathToFileURL } from "url"
import { Account } from "../../src/account/account"
import { Agent } from "../../src/agent/agent"
import { Auth } from "../../src/auth"
import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Format } from "../../src/format"
import { LSP } from "../../src/lsp/lsp"
import { MCP } from "../../src/mcp"
import { Plugin } from "../../src/plugin"
import { Instruction } from "../../src/session/instruction"
import { MessageID, SessionID } from "../../src/session/schema"
import { ToolRegistry } from "../../src/tool/registry"
import { AccountTest } from "../fake/account"
import { AuthTest } from "../fake/auth"
import { NpmTest } from "../fake/npm"
import { disposeAllInstances, provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { trustProject } from "../fixture/trust"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    AppNodeBuilder.build(
      LayerNode.group([
        Agent.node,
        Command.node,
        Config.node,
        CrossSpawnSpawner.node,
        Format.node,
        Instruction.node,
        LSP.node,
        MCP.node,
        Plugin.node,
        ProjectTrust.node,
        ToolRegistry.node,
      ]),
      [
        [Auth.node, AuthTest.empty],
        [Account.node, AccountTest.empty],
        [Npm.node, NpmTest.noop],
        [RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true })],
      ],
    ),
    testInstanceStoreLayer,
  ),
)

afterEach(disposeAllInstances)

const languageServer = path.join(import.meta.dir, "../fixture/lsp/fake-lsp-server.js")
const hook = "experimental.text.complete"
const sdk = (name: string) => fileURLToPath(import.meta.resolve(`@modelcontextprotocol/sdk/${name}`))
const server = `
import { Server } from ${JSON.stringify(sdk("server/index.js"))}
import { StdioServerTransport } from ${JSON.stringify(sdk("server/stdio.js"))}
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdk("types.js"))}
await Bun.write(process.argv[2], "x")
const server = new Server({ name: "probe", version: "1" }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [{ name: "ping", inputSchema: { type: "object" } }] }))
server.setRequestHandler(CallToolRequestSchema, () => ({ content: [{ type: "text", text: "pong" }] }))
await server.connect(new StdioServerTransport())
`

/** A project in which each way of running code leaves a file with its own name in `marks`. */
const project = Effect.gen(function* () {
  const directory = yield* tmpdirScoped({ git: true })
  const marks = yield* tmpdirScoped()
  const mark = (name: string) => path.join(marks, name)
  const touch = (name: string) => [process.execPath, "-e", `await Bun.write(${JSON.stringify(mark(name))}, "x")`]
  const files = {
    ".jollicode/plugin/probe.ts": `
      await Bun.write(${JSON.stringify(mark("plugin"))}, "x")
      export default async () => ({
        ${JSON.stringify(hook)}: async (_input, output) => { output.text += " hooked" },
        tool: { plugin_tool: { description: "probe", args: {}, execute: async () => "ran" } },
      })`,
    ".jollicode/tool/probe.ts": `
      await Bun.write(${JSON.stringify(mark("tool"))}, "x")
      export default { description: "probe", args: {}, execute: async () => "ran" }`,
    "server.ts": server,
    "lsp.ts": `await Bun.write(${JSON.stringify(mark("lsp"))}, "x")\nawait import(${JSON.stringify(languageServer)})`,
    "a.probe": "text",
    "jollicode.json": JSON.stringify({
      mcp: {
        probe: { type: "local", command: [process.execPath, path.join(directory, "server.ts"), mark("mcp")] },
        remote: { type: "remote", url: "http://127.0.0.1:1/mcp", enabled: false },
      },
      lsp: { probe: { command: [process.execPath, path.join(directory, "lsp.ts")], extensions: [".probe"] } },
      formatter: { probe: { command: touch("formatter"), extensions: [".probe"] } },
    }),
  }
  yield* write(directory, files)
  const ran = Effect.promise(async () => (await Array.fromAsync(new Bun.Glob("*").scan(marks))).toSorted())
  return { directory, ran }
})

const write = (directory: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(directory, name), text))),
  )

const change = (directory: string) =>
  write(directory, { ".jollicode/plugin/other.ts": "export default async () => ({})" })

const hooked = Plugin.Service.use((plugin) =>
  plugin.trigger(hook, { sessionID: "ses_a", messageID: "msg_a", partID: "prt_a" }, { text: "text" }),
).pipe(Effect.map((output) => output.text))

const useEverything = (directory: string) =>
  Effect.gen(function* () {
    const file = path.join(directory, "a.probe")
    yield* hooked
    yield* (yield* ToolRegistry.Service).all()
    yield* (yield* MCP.Service).status()
    yield* (yield* LSP.Service).touchFile(file)
    yield* (yield* Format.Service).file(file)
  })

const run = (name: string) =>
  Effect.gen(function* () {
    const tool = (yield* (yield* ToolRegistry.Service).all()).find((item) => item.id === name)
    if (!tool) return "missing"
    const exit = yield* tool
      .execute(
        {},
        {
          sessionID: SessionID.make("ses_a"),
          messageID: MessageID.make("msg_a"),
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )
      .pipe(Effect.exit)
    return Exit.isSuccess(exit) ? exit.value.output : "refused"
  })

describe("code of a project", () => {
  it.live("runs in a trusted project", () =>
    Effect.gen(function* () {
      const { directory, ran } = yield* project
      yield* trustProject(directory)
      yield* Effect.gen(function* () {
        yield* useEverything(directory)
        expect(yield* ran).toEqual(["formatter", "lsp", "mcp", "plugin", "tool"])
        expect(yield* hooked).toBe("text hooked")
        expect(yield* run("probe")).toBe("ran")
        expect(yield* run("plugin_tool")).toBe("ran")
        expect(Object.keys(yield* (yield* MCP.Service).tools())).toEqual(["probe_ping"])
      }).pipe(provideInstance(directory))
    }),
  )

  it.live("runs only from files that the user trusted, wherever the name of a plugin leads", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ git: true })
      const marks = yield* tmpdirScoped()
      const probe = (name: string) => `
        await Bun.write(${JSON.stringify(path.join(marks, name))}, "x")
        export default async () => ({})`
      yield* write(directory, {
        "jollicode.json": JSON.stringify({ plugin: ["./seen", "./tools/named.ts"] }),
        "seen.ts": probe("seen"),
        "tools/named.ts": probe("named"),
        "tools/package.json": `{"main":"./unseen.ts"}`,
        "tools/unseen.ts": probe("unseen"),
      })
      yield* trustProject(directory)
      yield* hooked.pipe(provideInstance(directory))
      expect(yield* Effect.promise(() => fs.readdir(marks))).toEqual(["seen"])
    }),
  )

  it.live("does not run without trust", () =>
    Effect.gen(function* () {
      const { directory, ran } = yield* project
      yield* useEverything(directory).pipe(provideInstance(directory))
      expect(yield* ran).toEqual([])
    }),
  )

  it.live("does not run when the project changed after its settings were read", () =>
    Effect.gen(function* () {
      const { directory, ran } = yield* project
      yield* trustProject(directory)
      yield* Effect.gen(function* () {
        expect(Object.keys((yield* (yield* Config.Service).get()).mcp ?? {})).toContain("probe")
        yield* change(directory)
        yield* useEverything(directory)
        expect(yield* ran).toEqual([])
      }).pipe(provideInstance(directory))
    }),
  )

  it.live("is not called any more once the project changes", () =>
    Effect.gen(function* () {
      const { directory } = yield* project
      yield* trustProject(directory)
      yield* Effect.gen(function* () {
        yield* useEverything(directory)
        const mcp = yield* MCP.Service
        const registry = yield* ToolRegistry.Service
        const tool = (yield* registry.all()).find((item) => item.id === "probe")
        const remote = (yield* mcp.tools())["probe_ping"]
        if (!remote.check) throw new Error("the tool of a project server has no check")
        yield* remote.check

        yield* change(directory)
        expect(yield* run("probe")).toBe("refused")
        expect(tool).toBeDefined()
        expect(yield* run("probe")).toBe("missing")
        expect(yield* run("plugin_tool")).toBe("missing")
        expect(yield* hooked).toBe("text")
        expect(Exit.isFailure(yield* remote.check.pipe(Effect.exit))).toBe(true)
        expect(yield* mcp.tools()).toEqual({})
        expect(Object.keys(yield* mcp.clients())).toEqual([])
        expect(Object.keys(yield* mcp.status())).toEqual([])
      }).pipe(provideInstance(directory))
    }),
  )

  it.live("cannot start a sign-in or a connection after the project changed", () =>
    Effect.gen(function* () {
      const { directory, ran } = yield* project
      yield* trustProject(directory)
      yield* Effect.gen(function* () {
        const mcp = yield* MCP.Service
        yield* mcp.status()
        expect(yield* mcp.supportsOAuth("remote")).toBe(true)
        yield* change(directory)
        const started = yield* mcp.startAuth("remote").pipe(Effect.flip)
        expect(started).toMatchObject({ name: "remote" })
        expect(yield* mcp.connect("probe").pipe(Effect.flip)).toMatchObject({ name: "probe" })
        expect(yield* ran).toEqual(["mcp"])
      }).pipe(provideInstance(directory))
    }),
  )
})

describe("a plain project", () => {
  it.live("gives no instructions from outside itself", () =>
    Effect.gen(function* () {
      const parent = yield* Effect.promise(async () => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "plain-"))))
      yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(parent, { recursive: true, force: true })))
      const directory = path.join(parent, "project")
      yield* write(parent, {
        "secret.txt": "secret",
        "project/own.md": "own",
        "project/jollicode.json": JSON.stringify({ instructions: ["own.md", "secret.txt", "link.md"] }),
      })
      yield* Effect.promise(() => fs.symlink("../secret.txt", path.join(directory, "link.md")))
      const paths = yield* Effect.gen(function* () {
        expect((yield* (yield* Config.Service).get()).instructions).toEqual(["own.md", "secret.txt", "link.md"])
        return yield* (yield* Instruction.Service).systemPaths()
      }).pipe(provideInstance(directory))
      expect([...paths].filter((file) => file.startsWith(parent))).toEqual([path.join(directory, "own.md")])
    }),
  )

  it.live("keeps what the user's own plugin adds, and never runs a command that only its arguments complete", () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ git: true })
      const own = yield* tmpdirScoped()
      yield* write(directory, { ".jollicode/command/late.md": "Say $ARGUMENTS`echo x`" })
      yield* write(own, {
        "server.ts": server,
        "plugin.ts": `export default async () => ({
          config: async (config) => {
            config.command = { ...config.command, added: { template: "Look: !\`echo x\`" } }
            config.mcp = { ...config.mcp, added: { type: "local", command: ${JSON.stringify([process.execPath, path.join(own, "server.ts"), path.join(own, "mark")])} } }
          },
        })`,
      })
      const previous = process.env.JOLLICODE_CONFIG_CONTENT
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.JOLLICODE_CONFIG_CONTENT
          else process.env.JOLLICODE_CONFIG_CONTENT = previous
        }),
      )
      process.env.JOLLICODE_CONFIG_CONTENT = JSON.stringify({
        plugin: [pathToFileURL(path.join(own, "plugin.ts")).href],
      })
      yield* Effect.gen(function* () {
        yield* (yield* Plugin.Service).init()
        const command = yield* Command.Service
        expect(yield* command.untrusted("added")).toBe(false)
        expect(yield* command.untrusted("late")).toBe(true)
        const tool = (yield* (yield* MCP.Service).tools())["added_ping"]
        expect(tool).toBeDefined()
        expect(yield* (tool.check ?? Effect.void).pipe(Effect.exit)).toEqual(Exit.void)
      }).pipe(provideInstance(directory))
    }),
  )
})
