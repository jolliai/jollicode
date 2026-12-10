import { EOL } from "os"
import { Effect } from "effect"
import { Service } from "@opencode/client/effect/service"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.restart,
  Effect.fn("cli.service.restart")(function* () {
    const transport = yield* Service.restart({
      ...(yield* ServiceConfig.options({ checkVersion: true })),
      onReuse: (version) =>
        process.stderr.write(`Background service ${version ?? "unknown"} was reused; it was not restarted.\n`),
    })
    process.stdout.write(transport.url + EOL)
  }),
)
