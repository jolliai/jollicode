import { Credential } from "@opencode/core/credential"
import { ManagedCredential } from "@opencode/core/managed-credential"
import { CredentialPolicy } from "@opencode/core/credential-policy"
import { FileSystem } from "@opencode/core/filesystem"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { AbsolutePath } from "@opencode/core/schema"
import { ConflictError, InvalidRequestError } from "@opencode/protocol/errors"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { requireConnectable } from "./integration"

export const CredentialHandler = HttpApiBuilder.group(Api, "server.credential", (handlers) =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    // Credentials are global, so `integration.connect` is read from the global config Location, which carries managed
    // policy, the Console document, and user config.
    const services = locations.get(Location.Ref.make({ directory: AbsolutePath.make(global.config) }))
    const managed = yield* ManagedCredential.Service
    return handlers
      .handle("credential.policies", () => Effect.succeed({ data: managed.policies() }))
      .handle(
        "credential.preflight",
        Effect.fn(function* (ctx) {
          const data = yield* managed.preflight(ctx.params.integrationID, ctx.payload.confirmation).pipe(
            Effect.mapError(
              (error) =>
                new InvalidRequestError({
                  kind: "credential_migration",
                  message: error instanceof Error ? error.message : "Credential migration could not be completed",
                }),
            ),
          )
          return { data }
        }),
      )
      .handle(
        "credential.logout",
        Effect.fn(function* (ctx) {
          if (!managed.policy(ctx.params.integrationID)?.logout)
            return yield* new InvalidRequestError({
              kind: "managed_credential",
              message: "This integration does not support managed sign-out",
            })
          yield* managed.logout(ctx.params.integrationID).pipe(Effect.mapError(migrationRequired))
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "credential.list",
        Effect.fn(function* () {
          const credential = yield* Credential.Service
          return {
            data: entries(
              (yield* credential.all()).filter((item) => managed.policy(item.integrationID)?.export !== false),
            ),
          }
        }),
      )
      .handle(
        "credential.create",
        Effect.fn(function* (ctx) {
          if (managed.policy(ctx.payload.integrationID)?.create === false)
            return yield* new InvalidRequestError({
              kind: "managed_credential",
              message: `Use the login flow for ${ctx.payload.integrationID}`,
            })
          yield* requireConnectable(ctx.payload.integrationID).pipe(
            Effect.provide(services),
            // The global config directory always exists.
            Effect.catchIf((error) => error instanceof FileSystem.DirectoryNotFoundError, Effect.die),
          )
          const credential = yield* Credential.Service
          if (ctx.payload.id && (yield* credential.get(ctx.payload.id)))
            return yield* new ConflictError({
              resource: ctx.payload.id,
              message: `Credential already exists: ${ctx.payload.id}`,
            })
          const created = yield* credential.create(ctx.payload)
          const entry = entries(yield* credential.list(created.integrationID)).find((item) => item.id === created.id)
          return { data: entry ?? { ...created, active: false } }
        }),
      )
      .handle(
        "credential.update",
        Effect.fn(function* (ctx) {
          const credential = yield* Credential.Service
          yield* credential.update(ctx.params.credentialID, { label: ctx.payload.label })
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "credential.activate",
        Effect.fn(function* (ctx) {
          const credential = yield* Credential.Service
          yield* credential.activate(ctx.params.credentialID)
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "credential.remove",
        Effect.fn(function* (ctx) {
          // Removal goes through Integration so a sign-in method can revoke the credential remotely first.
          // The global config directory always exists.
          const integrations = yield* Integration.Service.pipe(Effect.provide(services), Effect.orDie)
          yield* integrations.connection.remove(ctx.params.credentialID).pipe(Effect.mapError(migrationRequired))
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)

function migrationRequired(error: CredentialPolicy.MigrationRequiredError) {
  return new InvalidRequestError({ kind: "credential_migration", message: error.message })
}

// Credential listings order each integration's selected credential last.
function entries(credentials: Credential.Info[]) {
  const selected = new Map(credentials.map((item) => [item.integrationID, item.id]))
  return credentials.map((item) => ({
    id: item.id,
    integrationID: item.integrationID,
    label: item.label,
    active: selected.get(item.integrationID) === item.id,
    value: item.value,
  }))
}
