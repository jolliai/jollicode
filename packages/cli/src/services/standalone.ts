import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import type { Jolli } from "@opencode/schema/jolli"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { OpenCode } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { InteractivePrompt } from "@opencode/server/interactive-prompt"
import { LocalInteraction } from "@opencode/util/local-interaction"
import { noTimeoutFetch } from "@opencode/util/no-timeout-fetch"
import { Deferred, Effect, Redacted, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomBytes } from "node:crypto"
import { selfCommand } from "../util/process"

export const interactiveEnv = "OPENCODE_STANDALONE_INTERACTIVE"
const Ready = Schema.Struct({ url: Schema.String, interactiveKey: Schema.optional(Schema.String) })
const decodeReady = Schema.decodeUnknownPromise(Schema.fromJsonString(Ready))

type Options = {
  readonly command?: ReadonlyArray<string>
  readonly interactive?: boolean
}

const startupDirectory = process.cwd()

function command(password: string, options: Options) {
  const [executable, ...args] = options.command ?? [...selfCommand(), "serve"]
  if (!executable) throw new Error("Failed to resolve standalone server command")
  return ChildProcess.make(executable, [...args, "--stdio", "--port", "0"], {
    cwd: startupDirectory,
    // Explicit entry wins over any password inherited from the parent.
    env: { [Brand.envPrefix + "PASSWORD"]: password, [interactiveEnv]: options.interactive ? "1" : "" },
    extendEnv: true,
    // The server treats EOF on this pipe as the end of its ownership lease.
    // The OS closes it even when the TUI is killed before Effect finalizers run.
    stdin: "pipe",
    stderr: BrandEnv.get("PRINT_LOGS") === "1" ? "inherit" : "ignore",
    killSignal: "SIGTERM",
    forceKillAfter: "3 seconds",
  })
}

const makeEndpoint = Effect.fn("cli.standalone.endpoint")(
  function* (options: Options) {
    const password = randomBytes(32).toString("base64url")
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const proc = yield* spawner.spawn(command(password, options))
    const readyLine = yield* Deferred.make<string, Error>()
    // Keep draining stdout after readiness so later server writes cannot hit EPIPE.
    yield* proc.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Deferred.succeed(readyLine, line)),
      Effect.ensuring(Deferred.fail(readyLine, new Error("Standalone server exited before reporting readiness"))),
      Effect.forkScoped,
    )
    const output = yield* Deferred.await(readyLine)
    const ready = yield* Effect.tryPromise({
      try: () => decodeReady(output),
      catch: () => new Error("Standalone server returned invalid readiness data"),
    })
    const endpoint = {
      url: ready.url,
      auth: { type: "basic" as const, username: Brand.authUsername, password },
      pid: proc.pid,
      exited: proc.exitCode,
    }
    if (!options.interactive || !ready.interactiveKey)
      return {
        ...endpoint,
        interactivePrompt: undefined,
        interactiveCommand: undefined,
        interactivePermissionReply: undefined,
        interactiveTrust: undefined,
        interactiveFormReply: undefined,
        interactiveCourseTask: undefined,
      }
    const key = Redacted.make(ready.interactiveKey)
    const origin = new URL(ready.url).origin
    const send = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(String(input))
      const session = url.pathname.startsWith("/api/session/")
      if (
        url.origin !== origin ||
        !LocalInteraction.allows(url.pathname) ||
        init?.method !== "POST" ||
        typeof init.body !== "string"
      )
        return Promise.reject(new Error("Unexpected request on the local interactive transport"))
      const headers = new Headers(init.headers)
      headers.set(
        InteractivePrompt.header,
        InteractivePrompt.sign(key, session ? url.pathname : url.pathname + url.search, init.body),
      )
      return noTimeoutFetch(input, { ...init, headers, redirect: "error" })
    }
    const client = OpenCode.make({
      baseUrl: endpoint.url,
      headers: Service.headers(endpoint),
      fetch: Object.assign(send, { preconnect: fetch.preconnect }),
    })
    return {
      ...endpoint,
      interactivePrompt: client.session.prompt,
      interactiveCommand: client.session.command,
      interactivePermissionReply: client.permission.reply,
      interactiveTrust: client.experimental.projectTrust.decide,
      interactiveFormReply: client.session.form.reply,
      interactiveCourseTask: (
        input: Omit<Parameters<typeof client.rpc.call>[0], "rpcID" | "method"> & { method: Jolli.CourseTaskMethod },
      ) => client.rpc.call({ ...input, rpcID: "jolli.course-task" }),
    }
  },
  Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)),
)

export function start(options: Options = {}) {
  return makeEndpoint(options)
}

export * as Standalone from "./standalone"
