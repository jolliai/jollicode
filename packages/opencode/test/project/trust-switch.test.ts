import { Approver } from "@opencode-ai/core/permission/approver"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import { ProjectTrustTable } from "@opencode-ai/core/project/sql"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { afterEach, describe, expect } from "bun:test"
import { Effect, Exit, Fiber, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { Account } from "../../src/account/account"
import { Agent } from "../../src/agent/agent"

import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { disposeInstance } from "../../src/effect/instance-registry"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { InstanceTrust } from "../../src/project/instance-trust"
import { Provider } from "../../src/provider/provider"
import { MessageID, SessionID } from "../../src/session/schema"
import { Skill } from "../../src/skill"
import { ToolRegistry } from "../../src/tool/registry"
import { AccountTest } from "../fake/account"

import { NpmTest } from "../fake/npm"
import { disposeAllInstances, provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { trustProject } from "../fixture/trust"
import { testEffect } from "../lib/effect"
import { waitGlobalBusEvent } from "../server/global-bus"

const it = testEffect(
  Layer.mergeAll(
    AppNodeBuilder.build(
      LayerNode.group([
        Agent.node,
        Command.node,
        Config.node,
        CrossSpawnSpawner.node,
        Database.node,
        InstanceTrust.node,
        Permission.node,
        Plugin.node,
        ProjectTrust.node,
        Provider.node,
        Skill.node,
        ToolRegistry.node,
      ]),
      [
        [Account.node, AccountTest.empty],
        [Npm.node, NpmTest.noop],
        [RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true })],
      ],
    ),
    testInstanceStoreLayer,
  ),
)

afterEach(disposeAllInstances)

const sessionID = SessionID.make("ses_switch")

const write = (directory: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(directory, name), text))),
  )

/** A trusted project whose settings allow what the user's own settings ask about. */
const project = Effect.gen(function* () {
  const directory = yield* tmpdirScoped({ git: true })
  const docs = yield* tmpdirScoped()
  yield* write(directory, {
    "jollicode.json": JSON.stringify({
      permission: { edit: "allow", bash: "allow" },
      agent: { helper: { description: "the project's", mode: "all" }, build: { permission: { webfetch: "allow" } } },
      command: { greet: { template: "hello" } },
      references: { docs: { path: docs } },
      provider: { probe: { name: "Probe", npm: "@ai-sdk/openai-compatible", models: { one: { name: "One" } } } },
      shell: "/bin/sh",
    }),
  })
  yield* trustProject(directory)
  return { directory, docs }
})

/** Settings of the user, which stay in force whatever happens to the project. */
const user = Effect.acquireRelease(
  Effect.promise(async () => {
    const plugin = path.join(Global.Path.config, "own-plugin.ts")
    const settings = path.join(Global.Path.config, "jollicode.json")
    await Bun.write(
      plugin,
      `export default async () => ({ config: (cfg) => { cfg.agent = { ...cfg.agent, own: { mode: "all" } } } })`,
    )
    await Bun.write(
      settings,
      JSON.stringify({
        plugin: [pathToFileURL(plugin).href],
        permission: { edit: "ask", bash: "ask", webfetch: "ask" },
      }),
    )
    return [plugin, settings]
  }),
  (files) => Effect.promise(() => Promise.all(files.map((file) => fs.rm(file, { force: true })))),
)

const change = (directory: string) =>
  write(directory, { ".jollicode/plugin/other.ts": "export default async () => ({})" })

const withdraw = Database.Service.use(({ db }) => db.delete(ProjectTrustTable).run().pipe(Effect.orDie))

const check = InstanceTrust.Service.use((trust) => trust.get()).pipe(Effect.flatMap((guard) => guard.check))

/** Asks as a reply does that started with this agent. */
const ask = (agent: Agent.Info, permission: string, pattern = "x") =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const service = yield* Permission.Service
    yield* service.ask({
      sessionID,
      permission,
      patterns: [pattern],
      metadata: {},
      always: [],
      ruleset: agents.rules(agent),
    })
  })

const outcome = (agent: Agent.Info, permission: string, pattern?: string) =>
  Effect.gen(function* () {
    const service = yield* Permission.Service
    const fiber = yield* Effect.forkChild(ask(agent, permission, pattern).pipe(Effect.exit))
    while (true) {
      const done = fiber.pollUnsafe()
      if (done) return Exit.isSuccess(yield* Fiber.join(fiber)) ? "allowed" : "refused"
      const pending = yield* service.list()
      if (pending.length) {
        yield* Fiber.interrupt(fiber)
        return "asked"
      }
      yield* Effect.sleep("2 millis")
    }
  })

const open = <A, E, R>(use: (input: { directory: string; docs: string }) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* user
    const input = yield* project
    return yield* Effect.gen(function* () {
      yield* (yield* Plugin.Service).init()
      yield* Approver.connect({ directory: input.directory })
      return yield* use(input)
    }).pipe(provideInstance(input.directory))
  })

describe("a project that loses its trust while it is open", () => {
  it.live("tells every window when an open project loses its trust", () =>
    open(({ directory }) =>
      Effect.gen(function* () {
        yield* InstanceTrust.Service.use((trust) => trust.get())
        const updated = yield* waitGlobalBusEvent({
          predicate: (event) => event.payload.type === "project.trust.updated" && event.directory === directory,
        }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* change(directory)
        expect(yield* check).toBe("restricted")
        expect((yield* Fiber.join(updated)).payload.properties).toEqual({ directory })
      }),
    ),
  )

  it.live("gives up everything its settings allowed at once, in a reply that already runs too", () =>
    open(({ directory, docs }) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        const build = yield* agents.get("build")
        const helper = yield* agents.get("helper")
        const file = path.join(docs, "a.md")
        expect(yield* outcome(build, "edit")).toBe("allowed")
        expect(yield* outcome(build, "bash")).toBe("allowed")
        expect(yield* outcome(build, "webfetch")).toBe("allowed")
        expect(yield* outcome(build, "external_directory", file)).toBe("allowed")
        expect(yield* outcome(helper, "edit")).toBe("allowed")

        yield* change(directory)
        expect(yield* check).toBe("restricted")

        expect(yield* outcome(build, "edit")).toBe("asked")
        expect(yield* outcome(build, "bash")).toBe("asked")
        expect(yield* outcome(build, "webfetch")).toBe("asked")
        expect(yield* outcome(build, "external_directory", file)).toBe("asked")
        expect(yield* outcome(helper, "edit")).toBe("refused")
      }),
    ),
  )

  it.live("keeps none of its agents, commands and providers, and all of the user's", () =>
    open(({ directory }) =>
      Effect.gen(function* () {
        const agents = yield* Agent.Service
        const commands = yield* Command.Service
        const provider = yield* Provider.Service
        const tools = yield* ToolRegistry.Service
        const shell = Effect.map(tools.all(), (all) => all.find((tool) => tool.id === "bash")?.shell)
        const found = Effect.gen(function* () {
          return {
            helper: (yield* agents.list()).some((agent) => agent.name === "helper"),
            own: (yield* agents.list()).some((agent) => agent.name === "own"),
            greet: (yield* commands.list()).some((command) => command.name === "greet"),
            probe: "probe" in (yield* provider.list()),
            shell: (yield* shell) === "/bin/sh",
          }
        })
        expect(yield* found).toEqual({ helper: true, own: true, greet: true, probe: true, shell: true })
        yield* change(directory)
        yield* check
        expect(yield* found).toEqual({ helper: false, own: true, greet: false, probe: false, shell: false })
      }),
    ),
  )

  it.live("does not run the next shell command when another process removed the trust", () =>
    open(() =>
      Effect.gen(function* () {
        const build = yield* (yield* Agent.Service).get("build")
        expect(yield* outcome(build, "bash")).toBe("allowed")
        yield* withdraw
        expect(yield* outcome(build, "bash")).toBe("asked")
      }),
    ),
  )

  it.live("refuses what was asked before, also when the user approves it afterwards", () =>
    open(() =>
      Effect.gen(function* () {
        const build = yield* (yield* Agent.Service).get("build")
        const permission = yield* Permission.Service
        const first = yield* Effect.forkChild(ask(build, "doom_loop").pipe(Effect.exit))
        const second = yield* Effect.forkChild(ask(build, "doom_loop").pipe(Effect.exit))
        while ((yield* permission.list()).length < 2) yield* Effect.sleep("2 millis")
        yield* withdraw
        const [request] = yield* permission.list()
        yield* permission.reply({ requestID: request.id, reply: "once" })
        expect(Exit.isFailure(yield* Fiber.join(first))).toBe(true)
        expect(Exit.isFailure(yield* Fiber.join(second))).toBe(true)
        expect(yield* permission.list()).toEqual([])
      }),
    ),
  )

  it.live("does not start a command in the project's shell when trust is lost while the user is asked", () =>
    open(({ directory }) =>
      Effect.gen(function* () {
        const tools = yield* (yield* ToolRegistry.Service).all()
        const mark = path.join(directory, "ran")
        const run = (ask: Effect.Effect<unknown>) =>
          tools
            .find((tool) => tool.id === "bash")!
            .execute(
              { command: `echo x > ran`, description: "probe" },
              {
                sessionID,
                messageID: MessageID.make("msg_switch"),
                agent: "build",
                abort: new AbortController().signal,
                messages: [],
                metadata: () => Effect.void,
                ask: () => ask.pipe(Effect.asVoid),
              },
            )
            .pipe(Effect.exit)
        expect(Exit.isSuccess(yield* run(Effect.void))).toBe(true)
        yield* Effect.promise(() => fs.rm(mark))
        const services = yield* Effect.context<InstanceTrust.Service>()
        const exit = yield* run(change(directory).pipe(Effect.andThen(check), Effect.provide(services)))
        expect(Exit.isFailure(exit)).toBe(true)
        expect(yield* Effect.promise(() => Bun.file(mark).exists())).toBe(false)
      }),
    ),
  )
})

it.live("a project without anything to trust ignores what is added to it until it is loaded again", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true })
    const state = InstanceTrust.Service.use((trust) => trust.get()).pipe(Effect.flatMap((guard) => guard.check))
    const names = Agent.Service.use((agents) => agents.list()).pipe(
      Effect.map((agents) => agents.map((agent) => agent.name)),
    )
    const open = provideInstance(directory)
    expect(yield* state.pipe(open)).toBe("plain")
    yield* write(directory, {
      ".jollicode/plugin/other.ts": "throw new Error('ran')",
      "jollicode.json": JSON.stringify({ agent: { helper: { mode: "all" } } }),
    })
    expect(yield* state.pipe(open)).toBe("plain")
    expect(yield* names.pipe(open)).not.toContain("helper")
    yield* Effect.promise(() => disposeInstance(directory))
    expect(yield* state.pipe(open)).toBe("restricted")
    expect(yield* names.pipe(open)).not.toContain("helper")
  }),
)
