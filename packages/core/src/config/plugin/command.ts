export * as ConfigCommandPlugin from "./command.js"

import { ConfigTrust } from "../trust.js"
import { BrandEnv } from "@opencode/util/brand-env"

import { CommandTemplate } from "@opencode/jolli/command-template"
import { define } from "@opencode/plugin/effect/plugin"
import type { Entry } from "@opencode/schema/config"
import { ConfigCommand } from "@opencode/schema/config/command"
import { AppProcess } from "@opencode/util/process"
import path from "path"
import { Effect, Result, SchemaIssue, SchemaParser } from "effect"
import { ChildProcess } from "effect/process"
import { Agent } from "../../agent.js"
import { Command } from "../../command.js"
import { Config } from "../../config.js"
import { Location } from "../../location.js"
import { JolliSessionGate } from "../../plugin/jolli/session-gate.js"
import { Session } from "../../session.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionStore } from "../../session/store.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { ShellSelect } from "../../shell/select.js"
import { FSUtil } from "@opencode/util/fs-util"
import { ConfigMarkdown } from "../markdown.js"
import { ConfigEntryObserver } from "./entry-observer.js"
import { Isolation } from "../../isolation.js"
import { ProtectedPaths } from "../../isolation/paths.js"
import { ProtectedFile } from "../../isolation/file.js"

const decodeCommand = SchemaParser.decodeUnknownResult(ConfigCommand.Info)
const formatIssue = SchemaIssue.makeFormatterDefault()

export const Plugin = define({
  id: "opencode.config.command",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const fs = yield* FSUtil.Service
    const paths = yield* ProtectedPaths.Service
    const managed = Isolation.managed(yield* Isolation.Service)
    const loadEntry = Effect.fnUntraced(function* (entry: Entry) {
      const restricted = ConfigTrust.restriction(entry)
      if (entry.type === "document") return [{ restricted, commands: entry.info.commands }]
      if (entry.type !== "directory") return []
      // JOLLI: a managed service loads no commands from project directories (v1 #99).
      if (entry.scope === "project" && managed) return []
      const commands = yield* loadDirectory(fs, paths, entry.path)
      return [{ restricted, commands: Object.fromEntries(commands.map((command) => [command.name, command.info])) }]
    })
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const shell = yield* ShellSelect.Service
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const agents = yield* Agent.Service
    const subagents = yield* SubagentJob.Service
    const load = Effect.fn("ConfigCommandPlugin.load")(function* () {
      return yield* Effect.forEach(yield* config.entries(), loadEntry).pipe(Effect.map((documents) => documents.flat()))
    })
    const loaded = yield* ConfigEntryObserver.observeSources({
      config,
      event: ctx.event,
      directories: sourceDirectories,
      load,
      reload: ctx.command.reload(),
    })
    yield* ctx.command.transform((editor) => {
      for (const document of loaded.documents) {
        for (const [name, command] of Object.entries(document.commands ?? {})) {
          // JOLLI: configured commands cannot replace a managed service's built-in init and review commands.
          if (managed && builtins.has(name)) continue
          const subagent = command.subagent ?? command.subtask
          editor.add({
            name,
            description: command.description,
            execute: (input) =>
              Effect.gen(function* () {
                const agent = command.agent === undefined ? undefined : Agent.ID.make(command.agent)
                const commandAgent =
                  agent === undefined
                    ? undefined
                    : (yield* ctx.agent
                        .get({ agentID: agent })
                        .pipe(Effect.mapError((error) => Command.UnstartedError.from(name, error)))).data
                const model =
                  command.model === undefined
                    ? commandAgent?.model
                    : {
                        id: command.model.model,
                        providerID: command.model.providerID,
                        ...(command.model.variant === undefined ? {} : { variant: command.model.variant }),
                      }
                const runSubagent = subagent ?? commandAgent?.mode === "subagent"
                if (runSubagent && (yield* JolliSessionGate.protectedSession(store, input.sessionID)))
                  return yield* new Command.UnstartedError({
                    command: name,
                    message: "Commands that run a subagent are not available in course sessions yet.",
                  })
                const expanded = yield* evaluateTemplate(command.template, input.prompt.text, {
                  command: name,
                  location,
                  processes,
                  shell,
                  beforeShell: managed
                    ? Effect.fail(
                        new Error("Managed Jolli Code does not run shell commands embedded in command templates."),
                      )
                    : (document.restricted ?? Effect.succeed(false)).pipe(
                        Effect.flatMap((restricted) =>
                          restricted
                            ? Effect.fail(
                                new Error("Project configuration needs approval before running shell commands."),
                              )
                            : JolliSessionGate.protectedSession(store, input.sessionID),
                        ),
                        Effect.flatMap((protectedSession) =>
                          protectedSession
                            ? Effect.fail(new Error("Command templates cannot run shell commands in a course session."))
                            : Effect.void,
                        ),
                      ),
                })
                if (runSubagent) {
                  const parent = yield* sessions.get(input.sessionID)
                  const selected = yield* agents.select(agent ?? parent.agent)
                  const child = yield* sessions.create({
                    parentID: parent.id,
                    title: command.description ?? name,
                    agent: selected.id,
                    model: model ?? selected.info?.model ?? parent.model,
                  })
                  yield* sessions.prompt({
                    ...input.prompt,
                    sessionID: child.id,
                    text: ["You are a subagent spawned by another session.", expanded.text].join("\n"),
                    resume: false,
                  })
                  const recovery = {
                    kind: "subagent" as const,
                    parentSessionID: parent.id,
                    childSessionID: child.id,
                    agent: selected.id,
                    description: command.description ?? name,
                  }
                  yield* subagents.start(recovery)
                  return
                }
                if (agent !== undefined) {
                  const session = yield* ctx.session.get({ sessionID: input.sessionID })
                  if (session.agent !== agent) yield* ctx.session.switchAgent({ sessionID: input.sessionID, agent })
                }
                if (model !== undefined) yield* ctx.session.switchModel({ sessionID: input.sessionID, model })
                yield* SessionAdmission.withExpandedCommand(
                  {
                    sessionID: input.sessionID,
                    messageID: input.experimental?.messageID,
                    name,
                    text: input.prompt.text,
                  },
                  expanded,
                  ctx.session.prompt({
                    ...input.prompt,
                    sessionID: input.sessionID,
                    id: input.experimental?.messageID,
                    text: expanded.text,
                    delivery: input.delivery,
                  }),
                )
              }).pipe(Effect.asVoid),
          })
        }
      }
    })
  }),
})

const builtins = new Set(["init", "review"])

// Keep in sync with the loadDirectory scan pattern and the name-strip regex in decode.
const sourceDirectories = ["command", "commands"] as const

function loadDirectory(fs: FSUtil.Interface, paths: ProtectedPaths.Interface, directory: string) {
  return Effect.gen(function* () {
    const files = yield* fs
      .scan("{command,commands}/**/*.md", { cwd: directory, absolute: true, dot: true, symlink: true })
      .pipe(Effect.orElseSucceed(() => [] as string[]))
    return yield* Effect.forEach(files.toSorted(), (filepath) =>
      paths.assert(filepath, "read").pipe(
        Effect.andThen(ProtectedFile.readStringSafe(paths, fs, filepath)),
        Effect.flatMap((content) => (content === undefined ? Effect.undefined : decode(directory, filepath, content))),
        Effect.catch((cause) =>
          Effect.logWarning("command file skipped", { filepath, cause }).pipe(Effect.as(undefined)),
        ),
      ),
    ).pipe(
      Effect.map((commands) =>
        commands.filter((command): command is { name: string; info: ConfigCommand.Info } => command !== undefined),
      ),
    )
  })
}

const decode = Effect.fnUntraced(function* (directory: string, filepath: string, content: string) {
  const markdown = ConfigMarkdown.parseOption(content)
  if (!markdown) {
    yield* Effect.logWarning("command file skipped", { filepath, reason: "markdown" })
    return
  }
  const info = decodeCommand({
    ...ConfigMarkdown.joinLegacyVariant(markdown.data),
    template: markdown.content.trim(),
  })
  if (Result.isFailure(info)) {
    yield* Effect.logWarning("command file skipped", {
      filepath,
      reason: "frontmatter",
      issue: formatIssue(info.failure),
    })
    return
  }
  return {
    name: path
      .relative(directory, filepath)
      .replaceAll("\\", "/")
      .replace(/^(command|commands)\//, "")
      .replace(/\.md$/, ""),
    info: info.success,
  }
})

function evaluateTemplate(
  template: string,
  input: string,
  services: {
    readonly command: string
    readonly location: Location.Info
    readonly processes: AppProcess.Interface
    readonly shell: ShellSelect.Interface
    readonly beforeShell: Effect.Effect<void, Error>
  },
) {
  return Effect.gen(function* () {
    const expansion = CommandTemplate.substitute(template, input)
    const commands = CommandTemplate.shellCommands(expansion)
    if (commands.length === 0) return expansion
    if (commands.some((command) => expansion.ranges.some(([start, end]) => start < command.end && end > command.start)))
      return yield* new Command.UnstartedError({
        command: services.command,
        message: "Command arguments cannot be interpolated into shell commands",
      })
    const shell = yield* services.beforeShell.pipe(
      Effect.andThen(services.shell.resolve({ priority: "config" })),
      Effect.mapError((error) => Command.UnstartedError.from(services.command, error)),
    )
    const outputs = yield* Effect.forEach(
      commands,
      (command) =>
        services.processes
          .run(
            ChildProcess.make(shell, ShellSelect.args(shell, command.command), {
              cwd: services.location.directory,
              env: BrandEnv.childEnv(),
              stdin: "ignore",
            }),
            { combineOutput: true },
          )
          .pipe(
            Effect.map((result) => ({
              ...command,
              output: (result.output ?? Buffer.concat([result.stdout, result.stderr])).toString("utf8"),
            })),
            Effect.mapError(
              (error) =>
                new Error(`Shell interpolation failed for ${JSON.stringify(command.command)}: ${error.message}`),
            ),
          ),
      { concurrency: 2 },
    )
    return CommandTemplate.withShellOutput(expansion, outputs)
  })
}
