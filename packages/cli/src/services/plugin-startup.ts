import { ClientError, type ConfigEntry, type IntegrationInfo, type OpenCodeClient } from "@opencode/client"
import { Model } from "@opencode/schema/model"
import { Clock, Effect, Predicate, Schedule } from "effect"
import { ConfigProduct } from "../config/product"

const OPTIONAL_CATALOG_WAIT = 20_000
/** Longer than the server's 45-second catalog refresh deadline. */
export const REQUIRED_CATALOG_WAIT = 60_000

type Location = { directory: string; workspace?: string }
type CatalogTarget = { integrationID?: string; providerID?: string }

/** Keeps the client's own error, which carries the server's message, rather than a generic wrapper. */
export function request<A>(run: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: (cause) => cause })
}

export const loadFlags = (client: OpenCodeClient, location: Location) =>
  Effect.tryPromise({
    try: (signal) => client.experimental.flag.get({ location }, { signal }),
    catch: (cause) => cause,
  }).pipe(
    Effect.map((response) => response.data),
    Effect.catch((cause) => (notFound(cause) ? Effect.succeed<Record<string, boolean>>({}) : Effect.fail(cause))),
  )

export class ModelCatalogError extends Error {
  override readonly name = "ModelCatalogError"

  constructor(
    readonly code: "failed" | "timeout",
    message: string,
  ) {
    super(message)
  }
}

export function expectedCatalogs(
  config: readonly ConfigEntry[],
  input: { providerID?: string; agent?: string; all?: boolean; flags?: Readonly<Record<string, boolean>> } = {},
): CatalogTarget[] {
  if (input.providerID) return [{ providerID: input.providerID }]
  const documents = config.filter((entry) => entry.type === "document")
  const agent = input.agent ?? documents.findLast((entry) => entry.info.default_agent)?.info.default_agent ?? "build"
  const model =
    documents.findLast((entry) => entry.info.agents?.[agent]?.model)?.info.agents?.[agent]?.model ??
    documents.findLast((entry) => entry.info.model)?.info.model
  if (!input.all && model)
    return [{ providerID: typeof model === "string" ? Model.Ref.parse(model).providerID : model.providerID }]
  const integrations = ConfigProduct.expectedModelIntegrations
    .filter((id) => !ConfigProduct.modelIntegrationFlags[id] || input.flags?.[ConfigProduct.modelIntegrationFlags[id]])
    .map((integrationID) => ({ integrationID }))
  // Listing all models waits on managed directories, rather than treating every configured
  // (possibly disabled or absent) provider as an asynchronous directory owner.
  if (input.all) return integrations
  return [
    ...integrations,
    ...Array.from(
      new Set([
        ...documents.flatMap((entry) => Object.keys(entry.info.providers ?? {})),
        ...(model ? [typeof model === "string" ? Model.Ref.parse(model).providerID : model.providerID] : []),
      ]),
      (providerID) => ({ providerID }),
    ),
  ]
}

export const waitForIntegration = Effect.fn("cli.waitForIntegration")(function* (
  client: OpenCodeClient,
  input: {
    location: Location
    integrationID: string
    ready?: (integration: IntegrationInfo) => boolean
    deadline?: number
  },
) {
  const remaining = Math.max(0, Math.min(5_000, (input.deadline ?? Infinity) - (yield* Clock.currentTimeMillis)))
  return yield* Effect.gen(function* () {
    while (true) {
      const result = yield* Effect.tryPromise({
        try: (signal) =>
          client.integration.get({ integrationID: input.integrationID, location: input.location }, { signal }),
        catch: (cause) => cause,
      }).pipe(Effect.catch((cause) => (notFound(cause) ? Effect.succeed(undefined) : Effect.fail(cause))))
      const integration =
        result?.data ??
        (yield* Effect.tryPromise({
          try: (signal) => client.integration.list({ location: input.location }, { signal }),
          catch: (cause) => cause,
        })).data.find((item) => item.name.toLowerCase() === input.integrationID.toLowerCase())
      if (integration && (input.ready?.(integration) ?? true)) return integration
      yield* Effect.sleep("25 millis")
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: remaining,
      orElse: () => Effect.fail(new Error(`Integration not found: ${input.integrationID}`)),
    }),
  )
})

export const waitForModelCatalog = Effect.fn("cli.waitForModelCatalog")(function* (
  client: OpenCodeClient,
  input: CatalogTarget & {
    location: Location
    deadline?: number
    flags?: Readonly<Record<string, boolean>>
    required?: boolean
  },
) {
  // An optional directory only shares the command's budget. A required one waits for the server's own verdict: the
  // server fails a refresh after 45 seconds (core/src/plugin/jolli/cache.ts), so a slow refresh that will still
  // succeed is not reported as a timeout here, and this bound only covers a server that stops answering.
  const remaining =
    input.required === false
      ? Math.max(0, Math.min(OPTIONAL_CATALOG_WAIT, (input.deadline ?? Infinity) - (yield* Clock.currentTimeMillis)))
      : REQUIRED_CATALOG_WAIT
  return yield* Effect.gen(function* () {
    while (true) {
      const integrations = yield* Effect.tryPromise({
        try: async (signal) => {
          if (input.integrationID)
            return [
              (
                await client.integration.get(
                  { integrationID: input.integrationID, location: input.location },
                  { signal },
                )
              ).data,
            ]
          return (await client.integration.list({ location: input.location }, { signal })).data
        },
        catch: (cause) => cause,
      }).pipe(Effect.catch((cause) => (notFound(cause) ? Effect.succeed([]) : Effect.fail(cause))))
      const matching = input.integrationID
        ? integrations
        : integrations.filter((integration) => {
            const catalog = integration.experimental?.modelCatalog
            return catalog && (!input.providerID || catalog.providerIDs.includes(input.providerID))
          })
      const failed = matching.find((integration) => integration.experimental?.modelCatalog?.status === "failed")
      if (failed && input.required !== false)
        return yield* Effect.fail(
          new ModelCatalogError(
            "failed",
            `Model catalog for ${failed.id} failed: ${failed.experimental?.modelCatalog?.error?.message ?? "unavailable"}`,
          ),
        )
      if (
        matching.length > 0 &&
        matching.every((integration) => {
          const status = integration.experimental?.modelCatalog?.status
          return (
            status === undefined ||
            status === "ready" ||
            status === "empty" ||
            (status === "failed" && input.required === false)
          )
        })
      )
        return matching
      if (matching.length === 0 && input.providerID) {
        const providerID = input.providerID
        const provider = yield* Effect.tryPromise({
          try: (signal) => client.provider.get({ providerID, location: input.location }, { signal }),
          catch: (cause) => cause,
        }).pipe(Effect.catch((cause) => (notFound(cause) ? Effect.succeed(undefined) : Effect.fail(cause))))
        if (provider) {
          const owner = integrations.find(
            (integration) => integration.id === (provider.data.integrationID ?? input.providerID),
          )
          if (owner && !owner.experimental?.modelCatalog) return [owner]
          if (!owner && provider.data.integrationID === undefined) return []
        }
        // An absent ordinary provider has no directory lifecycle to await. Product-owned
        // providers must still wait when their asynchronous integration has not registered.
        const owner = ConfigProduct.modelProviderIntegrations[providerID]
        if (!provider && (!owner || input.flags?.[ConfigProduct.modelIntegrationFlags[owner]] === false)) return []
      }
      yield* Effect.sleep("25 millis")
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: remaining,
      // An optional directory only improves the default; when it never settles the command goes on without it.
      orElse: () =>
        input.required === false
          ? Effect.succeed([])
          : Effect.fail(
              new ModelCatalogError(
                "timeout",
                `Timed out waiting for model catalog${input.integrationID || input.providerID ? ` for ${input.integrationID ?? input.providerID}` : ""}`,
              ),
            ),
    }),
  )
})

export function notFound(cause: unknown) {
  if (Predicate.hasProperty(cause, "_tag"))
    return cause._tag === "IntegrationNotFoundError" || cause._tag === "ProviderNotFoundError"
  return (
    cause instanceof ClientError &&
    cause.reason === "UnexpectedStatus" &&
    Predicate.hasProperty(cause.cause, "status") &&
    cause.cause.status === 404
  )
}

// Catalog reads return whatever is loaded, and a cold Location lists no plugins until its first activation.
// One-shot commands read once and exit, so they give that activation a moment before reading.
export const waitForPlugins = (client: OpenCodeClient, directory: string) =>
  Effect.tryPromise((signal) => client.plugin.list({ location: { directory } }, { signal })).pipe(
    Effect.repeat({
      until: (plugins) => plugins.data.length > 0,
      schedule: Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: "5 seconds" })),
    }),
    Effect.ignore,
  )
