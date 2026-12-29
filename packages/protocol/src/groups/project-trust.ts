import { ProjectTrustSchema } from "@opencode/schema/project-trust"
import { Location } from "@opencode/schema/location"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { ConflictError, ForbiddenError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

const annotations = (method: string, summary: string) =>
  OpenApi.annotations({
    identifier: `experimental.projectTrust.${method}`,
    summary,
    description: `${summary}. Experimental: may change without compatibility guarantees.`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const ProjectTrustGroup = HttpApiGroup.make("server.projectTrust").add(
  HttpApiEndpoint.get("projectTrust.get", "/api/experimental/project-trust", {
    query: LocationQuery,
    success: Location.response(ProjectTrustSchema.Report),
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(annotations("get", "Inspect current project trust")),
  HttpApiEndpoint.post("projectTrust.decide", "/api/experimental/project-trust", {
    query: LocationQuery,
    payload: Schema.Struct({
      fingerprint: Schema.String,
      decision: Schema.Literals(["trusted", "declined"]),
    }),
    success: HttpApiSchema.NoContent,
    error: [ConflictError, ForbiddenError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(annotations("decide", "Record a decision for the reviewed project fingerprint")),
  HttpApiEndpoint.delete("projectTrust.revoke", "/api/experimental/project-trust", {
    query: LocationQuery,
    success: HttpApiSchema.NoContent,
    error: [ForbiddenError, ServiceUnavailableError],
  })
    .annotateMerge(locationQueryOpenApi)
    .annotateMerge(annotations("revoke", "Forget all decisions for the repository")),
)
