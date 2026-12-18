import { Context, Effect, FileSystem, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServerConnection } from "../../services/server-connection"
import { Env } from "../../env"
import { Config } from "../../config"
import { resolve } from "@opencode/tui/config"
import { Global } from "@opencode/util/global"
import { OPENCODE_LOCAL } from "../../version"

export default Runtime.handler(Commands.commands.mini, (input) =>
  Effect.gen(function* () {
    const { runMini, validateMiniTerminal } = yield* Effect.promise(() => import("../../mini"))
    yield* Effect.promise(async () => validateMiniTerminal())
    const server = yield* ServerConnection.resolve({
      mismatch: OPENCODE_LOCAL ? "ignore" : "replace",
      // JOLLI: keyboard prompts in a real terminal may vouch for the student; --server has no such channel.
      interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    })
    const config = yield* Config.Service
    const global = yield* Global.Service
    const resolved = resolve(yield* config.get(), { terminalSuspend: process.platform !== "win32" })
    const fileSystem = yield* FileSystem.FileSystem
    const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
    const stream = ServerConnection.stream(server, runServicePromise)
    const service = server.service
    const prompt = server.interactivePrompt
    const command = server.interactiveCommand
    yield* Effect.promise(() =>
      runMini({
        server: {
          endpoint: server.endpoint,
          fetch: stream?.fetch,
          onStreamChange: stream?.onStreamChange,
          reconnect: stream?.reconnect,
          // Only a local target can move before the first subscription. Resolve it once per attempt.
          reconnectTarget: service ? (signal) => runServicePromise(service.reconnect(), { signal }) : undefined,
          environment: server.forwardSessionEnvironment ? Env.session() : undefined,
          interactive:
            prompt && command
              ? {
                  prompt,
                  command,
                  permissionReply: server.interactivePermissionReply,
                  formReply: server.interactiveFormReply,
                }
              : undefined,
        },
        continue: input.continue,
        session: Option.getOrUndefined(input.session),
        course: Option.getOrUndefined(input.course),
        assistant: Option.getOrUndefined(input.assistant),
        fork: input.fork,
        model: Option.getOrUndefined(input.model),
        agent: Option.getOrUndefined(input.agent),
        prompt: Option.getOrUndefined(input.prompt),
        replay: Option.getOrUndefined(input.replay) ?? resolved.mini?.replay ?? true,
        replayLimit: Option.getOrUndefined(input.replayLimit) ?? resolved.mini?.replay_limit,
        demo: input.demo,
        tuiConfig: resolved,
        config: {
          update: (update) => runServicePromise(config.update(update)),
        },
        paths: { home: global.home, state: global.state, log: global.log },
      }),
    )
  }),
)
