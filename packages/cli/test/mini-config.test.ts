import { NodeFileSystem } from "@effect/platform-node"
import { ClientError } from "@opencode/client/promise"
import { Jolli } from "@opencode/schema/jolli"
import { Global } from "@opencode/util/global"
import { Effect, Option } from "effect"
import { expect, spyOn, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { withEnv } from "../../core/test/fixture/env"
import { Config } from "../src/config"
import { Server } from "../src/commands/commands"
import { ServiceConfig } from "../src/services/service-config"
import { tmpdir } from "./fixture/tmpdir"
import { OPENCODE_VERSION } from "../src/version"

test.each([
  { target: "--server", managed: false, mode: "connected" },
  { target: "--server", managed: true, mode: "connected" },
  { target: "--server", managed: true, mode: "disconnect" },
  { target: "local", managed: true, mode: "disconnect" },
  { target: "local", managed: true, mode: "cancel during rediscovery" },
])(
  "mini $target initial session resolution through the CLI handler (managed $managed, $mode)",
  async ({ target, managed, mode }) => {
    const local = target === "local"
    const disconnect = mode !== "connected"
    const cancel = mode === "cancel during rediscovery"
    await using root = await tmpdir()
    const configDirectory = path.join(root.path, "config")
    const stateDirectory = path.join(root.path, "state")
    await mkdir(configDirectory, { recursive: true })
    await Bun.write(
      path.join(configDirectory, "cli.json"),
      JSON.stringify({
        keybinds: { "composer.subagent.interrupt": "ctrl+i" },
        leader: { timeout: 321 },
      }),
    )
    // Run the real CLI target resolver without opening a terminal or reading the test runner's stdin.
    const mini = await import("../src/mini")
    const host = await import("../src/mini-host")
    const io = await import("../src/util/io")
    using terminal = spyOn(mini, "validateMiniTerminal").mockImplementation(() => {})
    using resources = new DisposableStack()
    resources.use(spyOn(host, "resolveInteractiveStdin").mockReturnValue({ stdin: process.stdin, cleanup() {} }))
    resources.use(spyOn(io, "readStdin").mockResolvedValue(""))
    using run = spyOn(mini, "runMini")
    const frontend = await import("@opencode/tui/mini")
    let refuse = false
    const checking = Promise.withResolvers<"checking">()
    const release = Promise.withResolvers<void>()
    using render = spyOn(frontend, "runMiniFrontend").mockImplementation(async (input) => {
      // Cancel managed retries before the test runner times out if target resolution regresses.
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
      if (disconnect) {
        const failure = new ClientError("Transport")
        // Mini's first request reads the folder's flags, to know whether course sessions are on.
        using first = spyOn(input.sdk.experimental.flag, "get").mockRejectedValueOnce(failure)
        // Only local discovery may retry. A policy refusal during that retry must reach the caller.
        refuse = local
        // Course sessions are off here, so the course picker is never asked.
        const result = input.target(input.sdk, signal, async () => undefined)
        const settled = result.then(
          () => "fulfilled",
          () => "rejected",
        )
        try {
          if (!local) await expect(result).rejects.toBe(failure)
          else if (!cancel) await result
          else {
            expect(await Promise.race([checking.promise, settled])).toBe("checking")
            controller.abort()
            // Allow async interruption, but stop waiting before the policy client's 5s timeout.
            const pending = Promise.withResolvers<"pending">()
            resources.use(setTimeout(() => pending.resolve("pending"), 2_000))
            const status = await Promise.race([settled, pending.promise])
            expect(status).toBe("rejected")
          }
        } finally {
          release.resolve()
          await settled
          expect(first).toHaveBeenCalledTimes(1)
        }
        return
      }
      const session = await input.target(input.sdk, signal, async () => undefined)
      expect(session.sessionID).toBe("ses_initial")
    })
    const handler = (await import("../src/commands/handlers/mini")).default
    const paths: string[] = []
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const pathname = new URL(request.url).pathname
        paths.push(pathname)
        if (pathname === "/api/experimental/jolli/policy") {
          if (refuse && cancel) {
            checking.resolve("checking")
            await release.promise
          }
          const policy = { managed: !refuse, policyVersion: Jolli.MANAGED_POLICY_VERSION }
          refuse = false
          return Response.json(policy)
        }
        // Course sessions stay off: mini asks the server's flags before it resolves a target.
        if (pathname === "/api/experimental/flag") return Response.json({ data: {} })
        if (pathname === "/api/location") return Response.json({ directory: root.path })
        if (pathname === "/api/session") return Response.json({ data: { id: "ses_initial" } })
        if (pathname.endsWith("/environment")) return new Response(null, { status: 204 })
        return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
      },
    })

    if (local)
      await Bun.write(
        path.join(stateDirectory, ServiceConfig.filename()),
        JSON.stringify({
          id: "initial",
          pid: process.pid,
          version: OPENCODE_VERSION,
          url: server.url.toString(),
          managed: true,
        }),
      )

    const task = Effect.runPromise(
      withEnv({ JOLLICODE_MANAGED_CLI: managed ? "1" : "0" }, () =>
        handler({
          continue: false,
          session: Option.none(),
          fork: false,
          course: Option.none(),
          assistant: Option.none(),
          replay: true as never,
          replayLimit: Option.none(),
          model: Option.none(),
          agent: Option.none(),
          prompt: Option.none(),
          demo: false,
        }).pipe(
          Effect.provideService(Server, local ? Option.none() : Option.some(server.url.toString())),
          Effect.provide(Config.layer),
          Effect.provide(
            Global.layerWith({ config: configDirectory, state: stateDirectory, log: path.join(root.path, "log") }),
          ),
          Effect.provide(NodeFileSystem.layer),
          Effect.scoped,
        ),
      ),
    )

    if (local && mode === "disconnect") await expect(task).rejects.toThrow("was not started as a managed service")
    else await task
    expect(terminal.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0])
    expect(run).toHaveBeenCalledTimes(1)
    expect(render).toHaveBeenCalledTimes(1)
    const received = run.mock.calls[0][0]
    expect(received.server.environment === undefined).toBe(!local)
    expect(paths.includes("/api/session")).toBe(!disconnect)
    expect(paths).not.toContain("/api/session/ses_initial/environment")
    expect(typeof received.server.onStreamChange).toBe(managed ? "function" : "undefined")
    expect(typeof received.server.reconnect).toBe(managed ? "function" : "undefined")
    expect(typeof received.server.fetch).toBe(managed ? "function" : "undefined")
    const config = await received.tuiConfig
    expect(config?.leader.timeout).toBe(321)
    expect(config?.keybinds.get("composer.subagent.interrupt")).toMatchObject([{ key: "ctrl+i" }])
  },
)

test("mini handler forwards course options and gives --server no private channel", async () => {
  await using root = await tmpdir()
  const configDirectory = path.join(root.path, "config")
  const stateDirectory = path.join(root.path, "state")
  await mkdir(configDirectory, { recursive: true })
  const mini = await import("../src/mini")
  using resources = new DisposableStack()
  resources.use(spyOn(mini, "validateMiniTerminal").mockImplementation(() => {}))
  using run = spyOn(mini, "runMini").mockResolvedValue(undefined)
  const handler = (await import("../src/commands/handlers/mini")).default
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] }),
  })

  await Effect.runPromise(
    withEnv({ JOLLICODE_MANAGED_CLI: "0" }, () =>
      handler({
        continue: false,
        session: Option.none(),
        fork: false,
        course: Option.some("CS 101"),
        assistant: Option.some("Tutor"),
        replay: true as never,
        replayLimit: Option.none(),
        model: Option.none(),
        agent: Option.none(),
        prompt: Option.none(),
        demo: false,
      }).pipe(
        Effect.provideService(Server, Option.some(server.url.toString())),
        Effect.provide(Config.layer),
        Effect.provide(
          Global.layerWith({ config: configDirectory, state: stateDirectory, log: path.join(root.path, "log") }),
        ),
        Effect.provide(NodeFileSystem.layer),
        Effect.scoped,
      ),
    ),
  )

  const received = run.mock.calls[0][0]
  expect(received.course).toBe("CS 101")
  expect(received.assistant).toBe("Tutor")
  // An explicit --server has no private channel, so mini gets nothing that could vouch for course input.
  expect(received.server.interactive).toBeUndefined()
})
