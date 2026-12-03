import { Credential } from "@opencode/schema/credential"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { ConflictError, InvalidRequestError } from "../errors.js"

export const CredentialGroup = HttpApiGroup.make("server.credential")
  .add(
    HttpApiEndpoint.get("credential.policies", "/api/experimental/credential/policies", {
      success: Schema.Struct({ data: Schema.Array(Credential.ManagedPolicy) }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.credential.policies",
        summary: "List managed credential policies",
        description:
          "Experimental: may change without compatibility guarantees. Returns host-owned credential capabilities independently of plugin activation.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("credential.preflight", "/api/experimental/credential/:integrationID/preflight", {
      params: { integrationID: Credential.ManagedPolicy.fields.integrationID },
      payload: Schema.Struct({ confirmation: Schema.optionalKey(Schema.String) }),
      success: Schema.Struct({ data: Credential.Preflight }),
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.credential.preflight",
        summary: "Prepare managed credential login",
        description:
          "Experimental: may change without compatibility guarantees. Initializes a new store or returns a backup path and opaque migration challenge. Submit that challenge only after explicit confirmation.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("credential.logout", "/api/experimental/credential/:integrationID", {
      params: { integrationID: Credential.ManagedPolicy.fields.integrationID },
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "experimental.credential.logout",
        summary: "Sign out a managed integration",
        description:
          "Experimental: may change without compatibility guarantees. Clears an initialized managed integration without requiring a visible credential. Existing account data cannot be removed before migration preflight is confirmed.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("credential.list", "/api/credential", {
      success: Schema.Struct({ data: Schema.Array(Credential.Entry) }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "credential.list",
        summary: "List credentials",
        description:
          "List exportable integration credentials, including their secret values. Host-managed credentials with secret export disabled are omitted.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("credential.create", "/api/credential", {
      payload: Credential.CreateInput,
      success: Schema.Struct({ data: Credential.Entry }),
      error: [ConflictError, InvalidRequestError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "credential.create",
        summary: "Create credential",
        description:
          "Store an integration credential. It becomes the integration's active credential unless activate is false and the integration already has one. Fails with a conflict when the requested ID already exists, and with an invalid request when an `integration.connect` policy denies the integration.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("credential.update", "/api/credential/:credentialID", {
      params: { credentialID: Credential.ID },
      payload: Schema.Struct({ label: Schema.String }),
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "credential.update",
        summary: "Update credential",
        description: "Update a stored credential label.",
      }),
    ),
  )
  .annotateMerge(OpenApi.annotations({ title: "credential" }))
  .add(
    HttpApiEndpoint.post("credential.activate", "/api/credential/:credentialID/activate", {
      params: { credentialID: Credential.ID },
      success: HttpApiSchema.NoContent,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "credential.activate",
        summary: "Activate credential",
        description: "Activate a stored integration credential.",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.delete("credential.remove", "/api/credential/:credentialID", {
      params: { credentialID: Credential.ID },
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "credential.remove",
        summary: "Remove credential",
        description: "Remove a stored integration credential.",
      }),
    ),
  )
