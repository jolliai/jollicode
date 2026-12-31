export * as CommandPlugin from "./command.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { CommandInvocation } from "@opencode/plugin/effect/command"
import { JOLLI_MCP_SERVER } from "@opencode/jolli/mcp"
import { TypedText } from "@opencode/jolli/typed-text"
import { Effect, Stream } from "effect"
import { Bus } from "../bus.js"
import { Isolation } from "../isolation.js"
import { Command } from "../command.js"
import { Location } from "../location.js"
import { Mcp } from "../mcp/index.js"
import { SessionAdmission } from "../session/admission.js"
import { SessionStore } from "../session/store.js"
import { JolliSessionGate } from "./jolli/session-gate.js"
import PROMPT_INITIALIZE from "./command/initialize.txt"
import PROMPT_REVIEW from "./command/review.txt"

export const Plugin = define({
  id: "opencode.command",
  effect: Effect.fn(function* (ctx) {
    const location = yield* Location.Service
    const mcp = yield* Mcp.Service
    const bus = yield* Bus.Service
    const sessions = yield* SessionStore.Service
    const managed = Isolation.managed(yield* Isolation.Service)
    const runTemplate = (name: "init" | "review", template: string) => (input: CommandInvocation) => {
      const expanded = append(template.replace("${path}", location.project.directory), input.prompt.text)
      return SessionAdmission.withExpandedCommand(
        { sessionID: input.sessionID, messageID: input.experimental?.messageID, name, text: input.prompt.text },
        expanded,
        ctx.session.prompt({
          ...input.prompt,
          sessionID: input.sessionID,
          id: input.experimental?.messageID,
          text: expanded.text,
          delivery: input.delivery,
        }),
      ).pipe(Effect.asVoid)
    }
    const loaded = { prompts: [] as Mcp.Prompt[] }
    yield* bus.subscribe(Mcp.PromptsChanged).pipe(
      Stream.runForEach(() =>
        mcp.prompts().pipe(
          Effect.tap((prompts) => Effect.sync(() => (loaded.prompts = prompts))),
          Effect.andThen(ctx.command.reload()),
        ),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    loaded.prompts = yield* mcp.prompts()
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "init",
        description: "guided AGENTS.md setup",
        execute: runTemplate("init", PROMPT_INITIALIZE),
      })
      editor.add({
        name: "review",
        description: "review changes [commit|branch|pr], defaults to uncommitted",
        execute: runTemplate("review", PROMPT_REVIEW),
      })
      // JOLLI: a managed service offers MCP prompts from the authenticated course server only.
      for (const prompt of managed
        ? loaded.prompts.filter((item) => item.server === JOLLI_MCP_SERVER)
        : loaded.prompts) {
        const name = mcpCommandName(prompt.server, prompt.name)
        const declared = prompt.arguments ?? []
        editor.add({
          name,
          description: prompt.description,
          execute: (input) =>
            Effect.gen(function* () {
              if (yield* JolliSessionGate.protectedSession(sessions, input.sessionID))
                return yield* new Command.UnstartedError({
                  command: name,
                  message: "MCP commands are not available in course sessions yet.",
                })
              const args = parseArguments(input.prompt.text)
              const missing = declared.filter((argument, index) => argument.required && args[index] === undefined)
              if (missing.length > 0)
                return yield* Effect.fail(
                  new Command.UnstartedError({
                    command: name,
                    message: `/${name} needs ${missing.map((argument) => argument.name).join(", ")}. Usage: /${name} ${declared
                      .map((argument) => (argument.required ? `<${argument.name}>` : `[${argument.name}]`))
                      .join(" ")}`,
                  }),
                )
              const result = yield* mcp
                .prompt({
                  server: prompt.server,
                  name: prompt.name,
                  // Optional arguments the user left out are omitted, not sent as empty strings.
                  args: Object.fromEntries(
                    declared.flatMap((argument, index) => {
                      const value = args[index]
                      return value === undefined ? [] : [[argument.name, value]]
                    }),
                  ),
                })
                .pipe(
                  Effect.mapError(
                    (error) => new Error(`MCP prompt ${prompt.server}:${prompt.name} failed: ${error.message}`),
                  ),
                )
              if (!result) return yield* Effect.fail(new Error(`MCP prompt not found: ${prompt.server}:${prompt.name}`))
              yield* ctx.session.prompt({
                ...input.prompt,
                sessionID: input.sessionID,
                id: input.experimental?.messageID,
                text: result.messages
                  .map((message) => promptMessageText(message.content))
                  .join("\n")
                  .trim(),
                delivery: input.delivery,
              })
            }).pipe(Effect.asVoid),
        })
      }
    })
  }),
})

function append(template: string, input: string) {
  const value = TypedText.typed(input.trim())
  const parts = template.split("$ARGUMENTS")
  if (parts.length === 1) return TypedText.join([template, value], "\n\n")
  return TypedText.join(parts.flatMap((part, index) => (index === 0 ? [part] : [value, part])))
}

function parseArguments(input: string) {
  return (input.match(argsRegex) ?? []).map((argument) => argument.replace(quoteTrimRegex, ""))
}

function promptMessageText(content: Mcp.PromptResult["messages"][number]["content"]) {
  if (content.type === "text") return content.text
  // An embedded text resource is part of the prompt; binary resources and media have no text to send.
  if (content.type === "resource" && "text" in content.resource) return content.resource.text
  return ""
}

function mcpCommandName(server: string, prompt: string) {
  return `${sanitize(server)}:${sanitize(prompt)}`
}

function sanitize(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_")
}

const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const quoteTrimRegex = /^["']|["']$/g
