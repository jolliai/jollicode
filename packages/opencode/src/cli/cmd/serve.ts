import { Effect } from "effect"
import { effectCmd } from "../effect-cmd"
import { withNetworkOptions, resolveNetworkOptions } from "../network"
import { Flag } from "@opencode-ai/core/flag/flag"
import { Brand } from "@opencode-ai/core/brand"
import { TrustNotice } from "@/project/trust-notice"

export const ServeCommand = effectCmd({
  command: "serve",
  builder: (yargs) => withNetworkOptions(yargs),
  describe: `starts a headless ${Brand.bin} server`,
  // Server loads instances per-request via x-jollicode-directory header — no
  // need for an ambient project InstanceContext at startup.
  instance: false,
  handler: Effect.fn("Cli.serve")(function* (args) {
    const { Server } = yield* Effect.promise(() => import("../../server/server"))
    if (!Flag.OPENCODE_SERVER_PASSWORD) {
      console.log("Warning: JOLLICODE_SERVER_PASSWORD is not set; server is unsecured.")
    }
    TrustNotice.enable()
    const opts = yield* resolveNetworkOptions(args)
    const server = yield* Effect.promise(() => Server.listen(opts))
    console.log(`${Brand.bin} server listening on http://${server.hostname}:${server.port}`)

    yield* Effect.never
  }),
})
