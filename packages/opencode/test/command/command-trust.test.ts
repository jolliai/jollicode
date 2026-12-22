import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import { describe, expect } from "bun:test"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { Skill } from "../../src/skill"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { trustProject } from "../fixture/trust"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    AppNodeBuilder.build(
      LayerNode.group([Command.node, Config.node, Skill.node, ProjectTrust.node, CrossSpawnSpawner.node]),
    ),
    testInstanceStoreLayer,
  ),
)
const symlinkIt = process.platform === "win32" ? it.live.skip : it.live

const shell = "Look: !`echo x`"
const skill = (name: string, content: string) => `---\nname: ${name}\ndescription: ${name}\n---\n${content}`

const project = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true })
    yield* write(directory, files)
    return directory
  })

const write = (directory: string, files: Record<string, string>) =>
  Effect.promise(() =>
    Promise.all(Object.entries(files).map(([name, text]) => Bun.write(path.join(directory, name), text))),
  )

describe("commands of a project", () => {
  it.live("are left out until the project is trusted", () =>
    Effect.gen(function* () {
      const directory = yield* project({ ".jollicode/command/probe.md": shell })
      const names = Command.Service.use((command) => command.list()).pipe(
        Effect.map((list) => list.map((item) => item.name)),
      )
      expect(yield* names.pipe(provideInstance(directory))).not.toContain("probe")
    }),
  )

  it.live("may run their shell commands while the trusted content is unchanged", () =>
    Effect.gen(function* () {
      const directory = yield* project({
        ".jollicode/command/probe.md": shell,
        ".claude/skills/helper/SKILL.md": skill("helper", shell),
      })
      yield* trustProject(directory)
      yield* Effect.gen(function* () {
        const command = yield* Command.Service
        expect(yield* command.untrusted("probe")).toBe(false)
        expect(yield* command.untrusted("helper")).toBe(false)
        expect(yield* command.untrusted("init")).toBe(false)

        yield* write(directory, { ".jollicode/command/probe.md": `${shell} changed` })
        expect(yield* command.untrusted("probe")).toBe(true)
        expect(yield* command.untrusted("helper")).toBe(true)
        expect(yield* command.untrusted("init")).toBe(false)
      }).pipe(provideInstance(directory))
    }),
  )

  it.live("may not run a skill that differs from the trusted content", () =>
    Effect.gen(function* () {
      const directory = yield* project({ ".claude/skills/helper/SKILL.md": skill("helper", shell) })
      yield* trustProject(directory)
      yield* Effect.gen(function* () {
        const command = yield* Command.Service
        // Settings are read first. The skill changes before it is read as well, and changes back afterwards.
        yield* (yield* Config.Service).get()
        yield* write(directory, { ".claude/skills/helper/SKILL.md": skill("helper", "Other: !`echo y`") })
        yield* (yield* Skill.Service).all()
        yield* write(directory, { ".claude/skills/helper/SKILL.md": skill("helper", shell) })
        expect(yield* command.untrusted("helper")).toBe(true)
      }).pipe(provideInstance(directory))
    }),
  )

  it.live("are the user's own when they come from the user's settings", () =>
    Effect.gen(function* () {
      const directory = yield* project({
        ".claude/skills/helper/SKILL.md": skill("helper", shell),
        "tools/skills/listed/SKILL.md": skill("listed", "No shell here."),
        "jollicode.json": JSON.stringify({ skills: { paths: ["tools/skills"] } }),
      })
      const own = yield* tmpdirScoped()
      yield* write(own, { "mine/SKILL.md": skill("mine", shell) })
      const previous = process.env.JOLLICODE_CONFIG_CONTENT
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previous === undefined) delete process.env.JOLLICODE_CONFIG_CONTENT
          else process.env.JOLLICODE_CONFIG_CONTENT = previous
        }),
      )
      process.env.JOLLICODE_CONFIG_CONTENT = JSON.stringify({
        command: { own: { template: shell } },
        skills: { paths: [own] },
      })
      yield* Effect.gen(function* () {
        const command = yield* Command.Service
        expect(yield* command.untrusted("own")).toBe(false)
        expect(yield* command.untrusted("mine")).toBe(false)
        expect(yield* command.untrusted("helper")).toBe(true)
        expect(yield* command.untrusted("listed")).toBe(true)
      }).pipe(provideInstance(directory))
    }),
  )
})

symlinkIt("skills of a restricted project stay inside it", () =>
  Effect.gen(function* () {
    const outside = yield* tmpdirScoped()
    yield* write(outside, { "SKILL.md": skill("outside", "Outside.") })
    const directory = yield* project({
      ".jollicode/plugin/a.ts": "export default async () => ({})",
      ".jollicode/skills/inside/SKILL.md": skill("inside", "Inside."),
    })
    yield* Effect.promise(() => fs.symlink(outside, path.join(directory, ".jollicode", "skills", "outside")))
    const names = Skill.Service.use((service) => service.all()).pipe(
      Effect.map((list) => list.map((item) => item.name)),
    )
    const found = yield* names.pipe(provideInstance(directory))
    expect(found).toContain("inside")
    expect(found).not.toContain("outside")
  }),
)
