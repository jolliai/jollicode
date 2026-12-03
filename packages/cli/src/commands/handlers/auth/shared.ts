import { Clock, Effect } from "effect"
import { OpenCode, type IntegrationInfo, type IntegrationMethod, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { ServerConnection } from "../../../services/server-connection"
import { notFound, request, waitForIntegration, waitForPlugins } from "../../../services/plugin-startup"
import { ConfigProduct } from "../../../config/product"

export const location = { directory: process.cwd() }

export const connect = Effect.fn("cli.auth.connect")(function* (input: ServerConnection.Args = {}) {
  const server = yield* ServerConnection.resolve(input)
  return {
    client: OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }),
    url: server.endpoint.url,
  }
})

export const createClient = (input: ServerConnection.Args = {}) =>
  connect(input).pipe(Effect.map((connection) => connection.client))

export { request }

export const loadPolicies = (client: OpenCodeClient) =>
  request((signal) => client.experimental.credential.policies({ signal })).pipe(
    Effect.catch((cause) =>
      notFound(cause) ? Effect.succeed(ConfigProduct.managedCredentialPolicies) : Effect.fail(cause),
    ),
  )

export const loadIntegrations = Effect.fn("cli.auth.integrations")(function* (
  client: OpenCodeClient,
  target?: string,
  method?: string,
) {
  if (!target) yield* waitForPlugins(client, location.directory)
  const current = yield* request((signal) => client.integration.list({ location }, { signal }))
  const normalized = target?.replace(/\/+$/, "")
  if (normalized) {
    // Another plugin may still be adding methods to an integration that is already listed, so a named
    // method is awaited too. Its absence is left to resolveMethod, which reports the available methods.
    const deadline = (yield* Clock.currentTimeMillis) + 5_000
    if (!current.data.some((integration) => matchesIntegration(integration, normalized)))
      yield* waitForIntegration(client, { location, integrationID: normalized, deadline })
    if (method)
      yield* waitForIntegration(client, {
        location,
        integrationID: normalized,
        deadline,
        ready: (integration) => connectMethods(integration).some((candidate) => matchesMethod(candidate, method)),
      }).pipe(Effect.ignore)
  }
  return yield* request((signal) => client.integration.list({ location }, { signal })).pipe(
    Effect.map((response) =>
      response.data.toSorted((a, b) => Number(b.id === "opencode-go") - Number(a.id === "opencode-go")),
    ),
  )
})

function matchesIntegration(integration: IntegrationInfo, target: string) {
  return integration.id === target || integration.name.toLowerCase() === target.toLowerCase()
}

export const resolveIntegration = Effect.fn("cli.auth.resolve-integration")(function* (
  integrations: IntegrationInfo[],
  target: string,
) {
  const normalized = target.replace(/\/+$/, "")
  const byID = integrations.find((integration) => integration.id === normalized)
  if (byID) return byID
  const matches = integrations.filter((integration) => integration.name.toLowerCase() === normalized.toLowerCase())
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    return yield* Effect.fail(
      new Error(
        `Integration name "${target}" is ambiguous: ${matches.map((integration) => integration.id).join(", ")}`,
      ),
    )
  }
  return yield* Effect.fail(new Error(`Integration not found: ${target}`))
})

export type ConnectMethod = Exclude<IntegrationMethod, { type: "env" }>

export function connectMethods(integration: IntegrationInfo) {
  return integration.methods
    .filter((method): method is ConnectMethod => method.type !== "env")
    .toSorted((a, b) => Number(a.type === "key") - Number(b.type === "key"))
}

export const resolveMethod = Effect.fn("cli.auth.resolve-method")(function* (methods: ConnectMethod[], target: string) {
  const matches = methods.filter((method) => matchesMethod(method, target))
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) return yield* Effect.fail(new Error(`Authentication method "${target}" is ambiguous`))
  const available = methods.map((method) => (method.type === "key" ? "key" : method.id)).join(", ")
  return yield* Effect.fail(
    new Error(`Authentication method not found: ${target}${available ? `. Available: ${available}` : ""}`),
  )
})

function matchesMethod(method: ConnectMethod, target: string) {
  const normalized = target.toLowerCase()
  if (method.type === "key") return normalized === "key" || method.label?.toLowerCase() === normalized
  return method.id === target || method.label.toLowerCase() === normalized
}
