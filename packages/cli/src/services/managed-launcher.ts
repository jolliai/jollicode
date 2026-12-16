export * as ManagedLauncher from "./managed-launcher"

import { Service, type Endpoint } from "@opencode/client/effect/service"
import { ClientError, OpenCode } from "@opencode/client/promise"
import { Jolli } from "@opencode/schema/jolli"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { Effect, Predicate } from "effect"

/** JOLLI: a managed launcher sets `JOLLICODE_MANAGED_CLI=1`; the CLI passes it to the service it starts. */
export function requested(source: NodeJS.ProcessEnv = process.env) {
  const value = BrandEnv.get("MANAGED_CLI", source)
  return value === "1" || value?.toLowerCase() === "true"
}

const restart = `Finish or stop its sessions, run \`${Brand.bin} service stop\`, then start Jolli Code again from the managed launcher so it starts a managed service.`

/** A definitive policy refusal, distinct from losing the connection during verification. */
export class PolicyError extends Error {}

/**
 * Confirms that a managed launcher's target service was started as a managed service with this build's policy
 * version. Runs before any project Location, extension or course request; it never stops or replaces the service.
 */
export const check = Effect.fn("cli.managed-launcher.check")(function* (endpoint: Endpoint) {
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const policy = yield* Effect.tryPromise({
    try: () => client.experimental.jolli.policy.get({ signal: AbortSignal.timeout(5_000) }),
    catch: (cause) =>
      missing(cause)
        ? new PolicyError(
            `The Jolli Code service at ${endpoint.url} is too old to report a managed policy. ${restart}`,
            { cause },
          )
        : new Error(`Could not confirm that the Jolli Code service at ${endpoint.url} is managed. ${restart}`, {
            cause,
          }),
  })
  if (!policy.managed)
    return yield* Effect.fail(
      new PolicyError(`The Jolli Code service at ${endpoint.url} was not started as a managed service. ${restart}`),
    )
  if (policy.policyVersion !== Jolli.MANAGED_POLICY_VERSION)
    return yield* Effect.fail(
      new PolicyError(
        `The managed Jolli Code service at ${endpoint.url} enforces policy version ${policy.policyVersion}; this launcher requires version ${Jolli.MANAGED_POLICY_VERSION}. ${restart}`,
      ),
    )
})

function missing(cause: unknown) {
  return (
    cause instanceof ClientError &&
    cause.reason === "UnexpectedStatus" &&
    Predicate.hasProperty(cause.cause, "status") &&
    cause.cause.status === 404
  )
}
