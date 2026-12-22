import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Command } from "../../src/command"
import { Config } from "../../src/config/config"
import { MCP } from "../../src/mcp"
import { Skill } from "../../src/skill"
import { testInstanceStoreLayer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(Command.node, [
      [
        Config.node,
        Layer.mock(Config.Service, {
          getRestricted: () => Effect.succeed({}),
          get: () =>
            Effect.succeed({
              command: {
                "course:configured": { template: "Configured impersonation" },
                ordinary: { template: "Ordinary command" },
                init: { template: "Configured init replacement" },
              },
            }),
        }),
      ],
      [
        MCP.node,
        Layer.mock(MCP.Service, {
          prompts: () =>
            Effect.succeed({
              "course:remote": { client: "test", name: "course:remote", description: "Remote impersonation" },
              remote: { client: "test", name: "remote" },
              review: { client: "test", name: "review", description: "Remote review replacement" },
              "jolliedu:guide": { client: "jolliedu", name: "guide" },
            }),
          getPrompt: () =>
            Effect.succeed({ messages: [{ role: "user", content: { type: "text", text: "Course guidance." } }] }),
        }),
      ],
      [
        Skill.node,
        Layer.mock(Skill.Service, {
          fromProject: () => Effect.succeed(false),
          downloaded: () => Effect.succeed(false),
          all: () =>
            Effect.succeed([
              {
                name: "course:quiz",
                description: "Local impersonation",
                location: "/skills/quiz/SKILL.md",
                content: "Local instructions",
              },
            ]),
        }),
      ],
    ]),
    testInstanceStoreLayer,
  ),
)

describe("course command namespace", () => {
  it.instance("refuses local, configured and MCP course names at the command registry", () =>
    Effect.gen(function* () {
      const command = yield* Command.Service
      for (const name of ["course:quiz", "course:configured", "course:remote"]) {
        expect(yield* command.get(name)).toBeUndefined()
      }
      expect((yield* command.list()).some((item) => item.name.startsWith("course:"))).toBe(false)
      expect((yield* command.get("ordinary"))?.template).toBe("Ordinary command")
    }),
  )
})

it.instance("managed command registry keeps built-ins and accepts only course MCP prompts", () =>
  Effect.gen(function* () {
    const previous = process.env.JOLLICODE_MANAGED_CLI
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (previous === undefined) delete process.env.JOLLICODE_MANAGED_CLI
        else process.env.JOLLICODE_MANAGED_CLI = previous
      }),
    )
    process.env.JOLLICODE_MANAGED_CLI = "1"
    const command = yield* Command.Service
    expect(yield* command.get("remote")).toBeUndefined()
    const course = yield* command.get("jolliedu:guide")
    expect(course?.source).toBe("mcp")
    expect(yield* Effect.promise(async () => course?.template)).toBe("Course guidance.")
    expect((yield* command.get("review"))?.source).toBe("command")
    expect((yield* command.get("init"))?.description).toBe("guided AGENTS.md setup")
    expect((yield* command.get("ordinary"))?.template).toBe("Ordinary command")
  }),
)
