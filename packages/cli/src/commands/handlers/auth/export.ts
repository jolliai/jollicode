import { EOL } from "node:os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { createClient, loadPolicies, loadIntegrations, request, resolveIntegration } from "./shared"
import { errorMessage } from "../../../util/error"

export default Runtime.handler(
  Commands.commands.auth.commands.export,
  Effect.fn("cli.auth.export")(
    function* (input) {
      const client = yield* createClient()
      const target = Option.getOrUndefined(input.target)
      const policies = yield* loadPolicies(client)
      // A protected integration may not register at all (its feature flag is off), so refuse it by ID before
      // waiting for it to appear; names still resolve through the integration list below.
      const refused = (id: string) => policies.find((policy) => policy.integrationID === id && !policy.export)
      const named = target && refused(target.replace(/\/+$/, "").toLowerCase())
      if (named) return yield* Effect.fail(new Error(`Credentials for ${named.integrationID} cannot be exported`))
      const integrationID = target
        ? (yield* resolveIntegration(yield* loadIntegrations(client, target), target)).id
        : undefined
      if (integrationID && refused(integrationID))
        return yield* Effect.fail(new Error(`Credentials for ${integrationID} cannot be exported`))
      const credentials = (yield* request((signal) => client.credential.list({ signal }))).filter(
        (credential) =>
          (!integrationID || credential.integrationID === integrationID) &&
          !policies.some((policy) => policy.integrationID === credential.integrationID && !policy.export),
      )
      if (process.stdout.isTTY)
        process.stderr.write(
          "Warning: the output contains secrets; redirect it to a file or pipe it to auth import" + EOL,
        )
      process.stdout.write(JSON.stringify(credentials, null, 2) + EOL)
    },
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(errorMessage(error) + EOL)
        process.exitCode = 1
      }),
    ),
  ),
)
