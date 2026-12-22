import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Flag } from "@opencode-ai/core/flag/flag"
import path from "path"
import { EffectBridge } from "@/effect/bridge"
import type { InstanceContext } from "@/project/instance-context"
import { Effect, Layer, Context, Schema } from "effect"
import { Config } from "@/config/config"
import { MCP } from "../mcp"
import { Skill } from "../skill"
import { InstanceTrust } from "@/project/instance-trust"
import { isDeepEqual } from "remeda"
import PROMPT_INITIALIZE from "./template/initialize.txt"
import PROMPT_REVIEW from "./template/review.txt"
import { LegacyEvent } from "@opencode-ai/schema/legacy-event"
import { CommandTemplate } from "@/session/command-template"
import { CourseSkillName } from "@opencode-ai/schema/course-skill-name"
import { JOLLI_MCP_SERVER } from "@opencode-ai/core/jolli/mcp"

type State = {
  commands: Record<string, Info>
  /** The commands that the project brings, with the skill each one was made from. */
  project: Map<string, Skill.Info | undefined>
  /** The commands whose text comes from somebody else each time, whatever the user agreed to. */
  foreign: Map<string, Foreign>
}

/** Where a command comes from whose text is neither the user's nor the project's. */
export type Foreign = "an MCP server" | "a downloaded skill"

export const Event = {
  Executed: LegacyEvent.CommandExecuted,
}

export const Info = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  source: Schema.optional(Schema.Literals(["command", "mcp", "skill"])),
  // Some command templates are lazy promises from MCP prompt resolution.
  template: Schema.Unknown,
  subtask: Schema.optional(Schema.Boolean),
  hints: Schema.Array(Schema.String),
}).annotate({ identifier: "Command" })

export type Info = Omit<Schema.Schema.Type<typeof Info>, "template"> & { template: Promise<string> | string }

export function hints(template: string) {
  const placeholders = Array.from(template.matchAll(CommandTemplate.PLACEHOLDER))
  const numbered = [...new Set(placeholders.flatMap((match) => (match[1] === undefined ? [] : [match[0]])))].sort()
  return placeholders.some((match) => match[1] === undefined) ? [...numbered, "$ARGUMENTS"] : numbered
}

export const Default = {
  INIT: "init",
  REVIEW: "review",
} as const

export interface Interface {
  readonly get: (name: string) => Effect.Effect<Info | undefined>
  readonly list: () => Effect.Effect<Info[]>
  /** Whether the project brings this command and the user did not trust it, or not in its present form. */
  readonly untrusted: (name: string) => Effect.Effect<boolean>
  /** Set for a command whose text the user did not write and may never have seen. */
  readonly foreign: (name: string) => Effect.Effect<Foreign | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Command") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const mcp = yield* MCP.Service
    const skill = yield* Skill.Service
    const trust = yield* InstanceTrust.Service

    const init = Effect.fn("Command.state")(function* (ctx: InstanceContext) {
      const cfg = yield* config.get()
      const own = (yield* config.getRestricted()).command ?? {}
      const managed = Flag.JOLLICODE_MANAGED_CLI
      const bridge = yield* EffectBridge.make()
      const commands: Record<string, Info> = {}
      const project: State["project"] = new Map()
      const foreign: State["foreign"] = new Map()

      commands[Default.INIT] = {
        name: Default.INIT,
        description: "guided AGENTS.md setup",
        source: "command",
        get template() {
          return PROMPT_INITIALIZE.replace("${path}", ctx.worktree)
        },
        hints: hints(PROMPT_INITIALIZE),
      }
      commands[Default.REVIEW] = {
        name: Default.REVIEW,
        description: "review changes [commit|branch|pr], defaults to uncommitted",
        source: "command",
        get template() {
          return PROMPT_REVIEW.replace("${path}", ctx.worktree)
        },
        subtask: true,
        hints: hints(PROMPT_REVIEW),
      }

      for (const [name, command] of Object.entries(cfg.command ?? {})) {
        if (CourseSkillName.isCourse(name)) continue
        if (managed && (name === Default.INIT || name === Default.REVIEW)) continue
        if (!isDeepEqual(own[name], command)) project.set(name, undefined)
        commands[name] = {
          name,
          agent: command.agent,
          model: command.model,
          description: command.description,
          source: "command",
          get template() {
            return command.template
          },
          subtask: command.subtask,
          hints: hints(command.template),
        }
      }

      const mcpPrompts = yield* mcp.prompts(managed ? JOLLI_MCP_SERVER : undefined)
      for (const [name, prompt] of Object.entries(mcpPrompts)) {
        if (CourseSkillName.isCourse(name)) continue
        if (managed && (prompt.client !== JOLLI_MCP_SERVER || commands[name])) continue
        project.delete(name)
        foreign.set(name, "an MCP server")
        commands[name] = {
          name,
          source: "mcp",
          description: prompt.description,
          get template() {
            return bridge.promise(
              mcp
                .getPrompt(
                  prompt.client,
                  prompt.name,
                  prompt.arguments
                    ? Object.fromEntries(prompt.arguments.map((argument, i) => [argument.name, `$${i + 1}`]))
                    : {},
                )
                .pipe(
                  Effect.map(
                    (template) =>
                      template?.messages
                        .map((message) => (message.content.type === "text" ? message.content.text : ""))
                        .join("\n") || "",
                  ),
                ),
            )
          },
          hints: prompt.arguments?.map((_, i) => `$${i + 1}`) ?? [],
        }
      }

      for (const item of yield* skill.all()) {
        if (CourseSkillName.isCourse(item.name)) continue
        if (commands[item.name]) continue
        if (yield* skill.fromProject(item.location)) project.set(item.name, item)
        if (yield* skill.downloaded(item.location)) foreign.set(item.name, "a downloaded skill")
        const dir = item.location === "<built-in>" ? undefined : path.dirname(item.location)
        commands[item.name] = {
          name: item.name,
          description: item.description,
          source: "skill",
          get template() {
            if (!dir) return item.content
            return [
              item.content,
              "",
              `Base directory for this skill: ${dir}`,
              "Relative paths in this skill (e.g., scripts/, references/) are relative to this base directory.",
            ].join("\n")
          },
          hints: [],
        }
      }

      return {
        commands,
        project,
        foreign,
      }
    })

    const state = yield* InstanceTrust.follow(init)

    const get = Effect.fn("Command.get")(function* (name: string) {
      const s = yield* state
      return s.commands[name]
    })

    const list = Effect.fn("Command.list")(function* () {
      const s = yield* state
      return Object.values(s.commands)
    })

    const untrusted = Effect.fn("Command.untrusted")(function* (name: string) {
      const s = yield* state
      if (!s.project.has(name)) return false
      const guard = yield* trust.get()
      const current = yield* guard.check
      const item = s.project.get(name)
      if (current === "restricted") return true
      // Settings are read together with the check that they are trusted. Without that check, only a command that came
      // from somewhere else, such as one of the user's plugins, may go on.
      if (!item) return current !== "trusted" && (yield* config.projectAdditions()).commands.has(name)
      if (current !== "trusted") return true
      // Skills are read later, so compare them.
      const file = guard.report().content?.files.find((file) => file.path === item.location)
      return !file?.text.includes(item.content)
    })

    const foreign = Effect.fn("Command.foreign")(function* (name: string) {
      return (yield* state).foreign.get(name)
    })

    return Service.of({ get, list, untrusted, foreign })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [Config.node, MCP.node, Skill.node, InstanceTrust.node],
})

export * as Command from "."
