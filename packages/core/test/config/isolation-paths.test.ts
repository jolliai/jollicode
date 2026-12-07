import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"
import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { Config } from "@opencode/core/config"
import { ConfigAgentPlugin } from "@opencode/core/config/plugin/agent"
import { ConfigCommandPlugin } from "@opencode/core/config/plugin/command"
import { ConfigCompatibilityPlugin } from "@opencode/core/config/plugin/compatibility"
import { ConfigSkillPlugin } from "@opencode/core/config/plugin/skill"
import { SkillScan } from "@opencode/core/config/plugin/skill-scan"
import { ConfigVariable } from "@opencode/core/config/variable"
import { Isolation } from "@opencode/core/isolation"
import { ProtectedPaths } from "@opencode/core/isolation/paths"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { AbsolutePath } from "@opencode/core/schema"
import { Skill } from "@opencode/core/skill"
import { Session } from "@opencode/core/session"
import { SessionInstructions } from "@opencode/core/session/instructions"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Directory } from "@opencode/schema/config"
import { Global } from "@opencode/util/global"
import { FSUtil } from "@opencode/util/fs-util"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../fixture/location"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "../plugin/fixture"

const it = testEffect(Layer.empty)
const secret = "SYNTHETIC_ISOLATION_SECRET"

const globals = (root: string) =>
  Global.layerWith({
    home: root,
    config: path.join(root, "config"),
    data: path.join(root, "data"),
    cache: path.join(root, "cache"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
  })

describe("isolated configuration file reads", () => {
  it.live("refuses protected file attachments and direct instruction injection", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const project = path.join(tmp.path, "project")
      const file = path.join(tmp.path, "config", "service.json")
      yield* Effect.promise(async () => {
        await fs.mkdir(project)
        await Bun.write(file, secret)
      })
      return yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const instructions = yield* SessionInstructions.Service
        const session = yield* sessions.create({
          location: Location.Ref.make({ directory: AbsolutePath.make(project) }),
        })
        const attachment = yield* sessions
          .prompt({
            sessionID: session.id,
            text: "Inspect attachment",
            resume: false,
            files: [{ uri: pathToFileURL(file).href }],
          })
          .pipe(Effect.flip)
        expect(attachment).toBeInstanceOf(Session.AttachmentError)
        const injection = yield* instructions.load({ sessionID: session.id, paths: [file] }).pipe(Effect.flip)
        expect(injection.message).toContain("Isolation blocks read")
        // A refused candidate found beside a readable one does not keep the readable one out.
        const nearby = path.join(project, "sub", "AGENTS.md")
        yield* Effect.promise(() => Bun.write(nearby, "nearby"))
        yield* instructions.load({ sessionID: session.id, paths: [file, nearby] })
      }).pipe(
        Effect.provide(
          makePluginTestLayer(undefined, undefined, [
            Isolation.node.replace(Isolation.testLayer(true)),
            Global.node.replace(globals(tmp.path)),
            Location.node.replace(Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(project) }))),
            Config.node.replace(Config.testLayer()),
            Watcher.node.replace(Watcher.testLayer),
          ]),
        ),
      )
    }),
  )

  it.live("substitutes empty for protected file references in both trusted and writable config", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const file = path.join(tmp.path, "config", "service.json")
      yield* Effect.promise(() => Bun.write(file, secret))
      return yield* Effect.gen(function* () {
        for (const trusted of [false, true]) {
          const text = yield* ConfigVariable.substitute({
            type: "virtual",
            source: "synthetic",
            dir: tmp.path,
            trusted,
            text: JSON.stringify({ agents: { build: { system: `{file:${file}}` } } }),
          })
          expect(JSON.parse(text).agents.build.system).toBe("")
        }
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([FSUtil.node, ProtectedPaths.node, Isolation.node]), [
            Isolation.node.replace(Isolation.testLayer(true)),
            Global.node.replace(globals(tmp.path)),
          ]),
        ),
      )
    }),
  )

  it.live("does not substitute a protected file through an ordinary hardlink", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const target = path.join(tmp.path, "config", "service.json")
      const alias = path.join(tmp.path, "project", "reference.md")
      yield* Effect.promise(async () => {
        await Bun.write(target, secret)
        await fs.mkdir(path.dirname(alias))
        await fs.link(target, alias)
        await Bun.write(path.join(tmp.path, "project", "ordinary.md"), "ordinary instructions")
      })
      yield* Effect.gen(function* () {
        const ordinary = yield* ConfigVariable.substitute({
          type: "virtual",
          source: "synthetic",
          dir: tmp.path,
          text: JSON.stringify({ system: "{file:project/ordinary.md}" }),
        })
        expect(JSON.parse(ordinary).system).toBe("ordinary instructions")
        const text = yield* ConfigVariable.substitute({
          type: "virtual",
          source: "synthetic",
          dir: tmp.path,
          text: JSON.stringify({ system: `{file:${alias}}` }),
        })
        expect(JSON.parse(text).system).toBe("")
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([FSUtil.node, ProtectedPaths.node, Isolation.node]), [
            Isolation.node.replace(Isolation.testLayer(true)),
            Global.node.replace(globals(tmp.path)),
          ]),
        ),
      )
    }),
  )

  // Creating file symlinks can require elevation on Windows.
  if (process.platform !== "win32")
    it.live("keeps loading other project config when an explicit config link is protected", () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const project = path.join(tmp.path, "project")
        const protectedFile = path.join(tmp.path, "config", "service.json")
        const explicit = path.join(project, "explicit.json")
        yield* Effect.promise(async () => {
          await Bun.write(protectedFile, JSON.stringify({ instructions: [secret] }))
          await Bun.write(path.join(project, "jollicode.json"), JSON.stringify({ instructions: ["safe.md"] }))
          await fs.symlink(protectedFile, explicit)
        })
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          const entries = yield* config.entries()
          expect(Config.latest(entries, "instructions")).toEqual(["safe.md"])
          expect(entries.some((entry) => entry.type === "document" && entry.path === explicit)).toBe(false)
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(Config.node, [
              Config.node.replace(Config.configured({ file: explicit, system: false, global: false })),
              Isolation.node.replace(Isolation.testLayer(true)),
              Global.node.replace(globals(tmp.path)),
              Location.node.replace(
                Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(project) })),
              ),
              Watcher.node.replace(Watcher.testLayer),
            ]),
          ),
        )
      }),
    )

  if (process.platform !== "win32")
    it.live("skips protected Markdown symlink and hardlink targets for agents, commands and skills", () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "project", ".opencode")
        const target = path.join(tmp.path, "config", "service.json")
        const content = (name: string) => `---\nname: ${name}\ndescription: ${name}\n---\n${secret}\n`
        yield* Effect.promise(async () => {
          await Bun.write(target, content("leaked"))
          for (const file of ["agents/leaked.md", "commands/leaked.md", "skills/leaked/SKILL.md"]) {
            await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true })
            await fs.symlink(target, path.join(directory, file))
          }
          for (const file of ["agents/linked.md", "commands/linked.md", "skills/linked/SKILL.md"]) {
            await fs.mkdir(path.dirname(path.join(directory, file)), { recursive: true })
            await fs.link(target, path.join(directory, file))
          }
          for (const file of ["agents/safe.md", "commands/safe.md", "skills/safe/SKILL.md"])
            await Bun.write(path.join(directory, file), content("safe").replace(secret, "ordinary instructions"))
        })
        return yield* Effect.gen(function* () {
          const agents = yield* Agent.Service
          const commands = yield* Command.Service
          const skills = yield* Skill.Service
          const plugins = yield* Plugin.Service
          const host = yield* PluginHost.make(plugins, "synthetic")
          yield* ConfigAgentPlugin.Plugin.effect(host)
          yield* ConfigCommandPlugin.Plugin.effect(host)
          yield* ConfigCompatibilityPlugin.Plugin.effect(host)
          yield* ConfigSkillPlugin.Plugin.effect(host)
          expect((yield* agents.get(Agent.ID.make("safe")))?.system).toBe("ordinary instructions")
          expect(yield* agents.get(Agent.ID.make("leaked"))).toBeUndefined()
          expect(yield* agents.get(Agent.ID.make("linked"))).toBeUndefined()
          expect((yield* commands.list()).map((command) => command.name)).toContain("safe")
          expect((yield* commands.list()).map((command) => command.name)).not.toContain("leaked")
          expect((yield* commands.list()).map((command) => command.name)).not.toContain("linked")
          expect((yield* skills.list()).map((skill) => skill.name)).toEqual([Skill.Name.make("safe")])
        }).pipe(
          Effect.provide(
            makePluginTestLayer(undefined, undefined, [
              Isolation.node.replace(Isolation.testLayer(true)),
              Global.node.replace(globals(tmp.path)),
              Location.node.replace(
                Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(path.dirname(directory)) })),
              ),
              Config.node.replace(
                Config.testLayer([new Directory({ type: "directory", path: AbsolutePath.make(directory) })]),
              ),
              Watcher.node.replace(Watcher.testLayer),
            ]),
          ),
        )
      }),
    )

  if (process.platform !== "win32")
    it.live("prunes protected skill directories and attached-file aliases", () =>
      Effect.gen(function* () {
        const tmp = yield* tmpdirScoped()
        const directory = path.join(tmp.path, "skills")
        const hidden = path.join(tmp.path, "state", "private")
        yield* Effect.promise(async () => {
          await Bun.write(path.join(hidden, "SKILL.md"), secret)
          await Bun.write(path.join(directory, "safe", "SKILL.md"), "ordinary instructions")
          await Bun.write(path.join(directory, "safe", "notes.md"), "notes")
          await fs.symlink(hidden, path.join(directory, "private"))
          await fs.symlink(path.join(hidden, "SKILL.md"), path.join(directory, "safe", "private.md"))
        })
        return yield* Effect.gen(function* () {
          expect(yield* SkillScan.scan(directory)).toEqual([path.join(directory, "safe", "SKILL.md")])
          const fs = yield* FSUtil.Service
          const prepared = yield* Skill.prepare(
            fs,
            Skill.Info.make({
              id: Skill.ID.make("safe"),
              name: Skill.Name.make("safe"),
              description: "safe",
              path: AbsolutePath.make(path.join(directory, "safe", "SKILL.md")),
              content: "ordinary instructions",
            }),
          )
          expect(prepared.output).toContain("notes.md")
          expect(prepared.output).not.toContain("private.md")
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(LayerNode.group([FSUtil.node, ProtectedPaths.node]), [
              Isolation.node.replace(Isolation.testLayer(true)),
              Global.node.replace(globals(tmp.path)),
            ]),
          ),
        )
      }),
    )
})
