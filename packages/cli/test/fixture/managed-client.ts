import { NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { ServerConnection } from "../../src/services/server-connection"

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const resolved = yield* ServerConnection.resolve({ autostart: !process.argv.includes("--one-off") })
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
