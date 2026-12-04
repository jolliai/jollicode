import { intro, outro, spinner } from "@clack/prompts"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { handlePromptErrors, requireInteractive } from "../../../ui/prompt"
import { createClient, loadPolicies, loadIntegrations, request } from "./shared"
import { chooseCredential, chooseIntegration } from "./account"

export default Runtime.handler(
  Commands.commands.auth.commands.logout,
  Effect.fn("cli.auth.logout")((input) =>
    logout({
      target: Option.getOrUndefined(input.target),
      credential: Option.getOrUndefined(input.credential),
    }).pipe(handlePromptErrors),
  ),
)

const logout = Effect.fn("cli.auth.logout.run")(function* (input: { target?: string; credential?: string }) {
  if (!input.target)
    yield* requireInteractive("Pass an integration ID or name when running without an interactive terminal")
  intro("Log out of an account")
  const client = yield* createClient()
  const policies = yield* loadPolicies(client)
  // A protected integration may not register at all (its feature flag is off), so match it by ID as export does.
  const id = input.target?.replace(/\/+$/, "").toLowerCase()
  const direct = policies.find((policy) => policy.integrationID === id && policy.logout)
  if (direct) {
    if (input.credential) return yield* Effect.fail(managedCredentialArgument(direct.integrationID))
    yield* request((signal) =>
      client.experimental.credential.logout({ integrationID: direct.integrationID }, { signal }),
    )
    outro("Done")
    return
  }
  const integrations = yield* loadIntegrations(client, input.target)
  const integration = yield* chooseIntegration(integrations, input.target)
  if (policies.some((policy) => policy.integrationID === integration.id && policy.logout)) {
    if (input.credential) return yield* Effect.fail(managedCredentialArgument(integration.id))
    yield* request((signal) => client.experimental.credential.logout({ integrationID: integration.id }, { signal }))
    outro("Done")
    return
  }
  if (!input.credential)
    yield* requireInteractive("Pass a credential ID or label when running without an interactive terminal")
  const credentialID = yield* chooseCredential(integration, "log out", input.credential)
  const progress = spinner()
  progress.start("Removing credential...")
  yield* request((signal) => client.credential.remove({ credentialID }, { signal })).pipe(
    Effect.tap(() => Effect.sync(() => progress.stop(`Removed account from ${integration.name}`))),
    Effect.tapCause(() => Effect.sync(() => progress.stop("Failed to remove credential", 1))),
  )
  outro("Done")
})

/** A host-managed integration signs out its one account as a whole; a named credential would be silently ignored. */
function managedCredentialArgument(integrationID: string) {
  return new Error(`${integrationID} signs out its host-managed account as a whole; omit the credential argument.`)
}
