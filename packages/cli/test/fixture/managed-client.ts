import { NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import path from "node:path"
import type { Resolved } from "../../src/services/server-connection"

// A reconnect that launches a contender must run the CLI entrypoint, not this fixture.
process.argv[1] = path.join(import.meta.dir, "../../src/index.ts")
const { ServerConnection } = await import("../../src/services/server-connection")

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const resolved: Resolved = yield* ServerConnection.resolve({
        autostart: !process.argv.includes("--one-off"),
      })
      if (process.argv.includes("--resolve-only")) {
        process.stdout.write(
          JSON.stringify({
            url: resolved.endpoint.url,
            standalone: resolved.standalone === true,
            managedLifecycle: resolved.service !== undefined,
            forwardSessionEnvironment: resolved.forwardSessionEnvironment,
          }),
        )
        return
      }
      if (!resolved.service) return yield* Effect.fail(new Error("Expected a managed connection"))
      const reconnected = yield* resolved.service.reconnect()
      yield* resolved.service.restart()
      const restarted = yield* resolved.service.reconnect()
      process.stdout.write(
        JSON.stringify({ initial: resolved.endpoint.url, reconnected: reconnected.url, restarted: restarted.url }),
      )
    }),
  ).pipe(
    Effect.provide(Global.layerWith({ config: process.env.JOLLICODE_CONFIG_DIR })),
    Effect.provide(NodeServices.layer),
  ),
).catch((error: unknown) => {
  process.stderr.write(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
