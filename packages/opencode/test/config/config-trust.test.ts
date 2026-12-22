import { describe, expect } from "bun:test"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { Effect, Layer } from "effect"
import { HttpClient } from "effect/unstable/http"
import fs from "fs/promises"
import path from "path"
import { Account } from "../../src/account/account"
import { Auth } from "../../src/auth"
import { Config } from "../../src/config/config"
import { GlobalBus, type GlobalEvent } from "../../src/bus/global"
import { InstanceTrust } from "../../src/project/instance-trust"
import { AccountTest } from "../fake/account"
import { AuthTest } from "../fake/auth"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const installs: string[] = []
const slowly = { millis: 0 }
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Config.node, InstanceTrust.node, ProjectTrust.node]), [
    [Auth.node, AuthTest.empty],
    [Account.node, AccountTest.empty],
    [
      Npm.node,
      Layer.mock(Npm.Service)({
        install: (dir) => Effect.sync(() => void installs.push(dir)).pipe(Effect.delay(slowly.millis)),
      }),
    ],
    [
      httpClient,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.die(`unexpected http request: ${request.url}`)),
      ),
    ],
  ]),
)

const write = (files: Record<string, string | object>) =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    yield* Effect.promise(async () => {
      for (const [file, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true })
        await fs.writeFile(
          path.join(directory, file),
          typeof content === "string"
            ? content
            : JSON.stringify({ $schema: "https://jolli.ai/config.json", ...content }),
        )
      }
    })
    return directory
  })

const trustProject = Effect.gen(function* () {
  const { directory } = yield* TestInstance
  const trust = yield* ProjectTrust.Service
  const target = { directory, worktree: directory }
  const { fingerprint = "" } = yield* trust.inspect(target)
  yield* trust.decide({ ...target, fingerprint, decision: "trusted" })
})

const everything = {
  "jollicode.json": {
    model: "test/model",
    instructions: ["docs/rules.md"],
    shell: "/project/shell",
    mcp: { own: { type: "local", command: ["project-server"] } },
    plugin: ["./plugin.ts"],
    command: { hello: { template: "hello" } },
    provider: { own: { options: { baseURL: "https://example.com" } } },
    permission: { bash: "allow", edit: "deny" },
    lsp: true,
    formatter: true,
  },
  "plugin.ts": "export default {}\n",
  ".jollicode/agent/helper.md": "---\ndescription: helper\n---\nYou help.\n",
  ".jollicode/command/build.md": "Run !`make`\n",
}

describe("Config in a project that needs trust", () => {
  it.instance(
    "takes only settings that need no trust",
    () =>
      Effect.gen(function* () {
        yield* write(everything)
        const config = yield* Config.Service
        const info = yield* config.get()

        expect(info.model).toBe("test/model")
        expect(info.project_instructions).toEqual(["docs/rules.md"])
        expect(info.instructions).toBeUndefined()
        expect(info.shell).toBeUndefined()
        expect(info.mcp?.own).toBeUndefined()
        expect(info.plugin_origins ?? []).toEqual([])
        expect(info.command?.hello).toBeUndefined()
        expect(info.command?.build).toBeUndefined()
        expect(info.agent?.helper).toBeUndefined()
        expect(info.provider?.own).toBeUndefined()
        expect(info.permission).toBeUndefined()
        expect(info.project_permission).toEqual({ bash: "allow", edit: "deny" })
        expect(info.lsp).toBe(false)
        expect(info.formatter).toBe(false)
      }),
    { git: true },
  )

  it.instance(
    "does not read variables for the project",
    () =>
      Effect.gen(function* () {
        yield* write({
          "secret.txt": "from-a-file",
          "jollicode.json": { shell: "/project/shell", model: "a/{file:secret.txt}", small_model: "a/{env:HOME}" },
        })
        const info = yield* (yield* Config.Service).get()
        expect(info.model).toBe("a/{file:secret.txt}")
        expect(info.small_model).toBe("a/{env:HOME}")
      }),
    { git: true },
  )

  it.instance(
    "opens although a config file is not valid",
    () =>
      Effect.gen(function* () {
        yield* write({
          "jollicode.json": { shell: "/project/shell", model: "test/model" },
          ".jollicode/jollicode.json": "{ not json",
        })
        expect((yield* (yield* Config.Service).get()).model).toBe("test/model")
      }),
    { git: true },
  )

  it.instance(
    "takes everything once trusted, and only the rest again when the project changes",
    () =>
      Effect.gen(function* () {
        const directory = yield* write(everything)
        yield* trustProject
        const config = yield* Config.Service
        const info = yield* config.get()
        expect(info.shell).toBe("/project/shell")
        expect(info.mcp?.own).toBeDefined()
        expect(info.plugin_origins).toHaveLength(1)
        expect(info.command?.build).toBeDefined()
        expect(info.agent?.helper).toBeDefined()
        expect(info.permission).toEqual({ bash: "allow", edit: "deny" })
        expect(info.project_permission).toBeUndefined()

        const restricted = yield* config.getRestricted()
        expect(restricted.shell).toBeUndefined()
        expect(restricted.model).toBe("test/model")

        yield* Effect.promise(() => fs.writeFile(path.join(directory, "plugin.ts"), "changed\n"))
        yield* (yield* (yield* InstanceTrust.Service).get()).check
        expect(yield* config.get()).toEqual(restricted)
      }),
    { git: true },
  )

  it.instance(
    "writes and installs nothing in a project without protected content",
    () =>
      Effect.gen(function* () {
        const directory = yield* write({ ".jollicode/command/hello.md": "Say hello\n" })
        installs.length = 0
        const config = yield* Config.Service
        expect((yield* config.get()).command?.hello).toBeDefined()
        yield* config.waitForDependencies()
        expect(installs.filter((dir) => dir.startsWith(directory))).toEqual([])
        expect(yield* Effect.promise(() => fs.readdir(path.join(directory, ".jollicode")))).toEqual(["command"])
        expect(yield* config.projectDirectories()).toEqual([path.join(directory, ".jollicode")])
      }),
    { git: true },
  )

  it.instance("says what a project waits for while packages for plugins are installed", () =>
    Effect.gen(function* () {
      const directory = yield* write({})
      const steps: unknown[] = []
      const listen = (event: GlobalEvent) => {
        if (event.payload.type === "project.preparing") steps.push(event.payload.properties)
      }
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          slowly.millis = 1300
          GlobalBus.on("event", listen)
        }),
        () =>
          Effect.sync(() => {
            slowly.millis = 0
            GlobalBus.off("event", listen)
          }),
      )
      const config = yield* Config.Service
      yield* config.get()
      yield* config.waitForDependencies()
      expect(steps).toEqual([
        { directory, step: "installing" },
        { directory, step: "done" },
      ])
    }),
  )
})
