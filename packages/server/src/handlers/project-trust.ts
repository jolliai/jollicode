import type { AbsolutePath } from "@opencode/schema/schema"
import { Bus } from "@opencode/core/bus"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { ProjectTrust } from "@opencode/core/project/trust"
import { LocationEvent } from "@opencode/schema/location-event"
import { ConflictError, ForbiddenError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { Context, Effect, Option, Redacted } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { ServerAuth } from "../auth"
import { InteractivePrompt } from "../interactive-prompt"
import { response } from "../location"
import { credentialFromRequest } from "../middleware/authorization"

export const ProjectTrustHandler = HttpApiBuilder.group(Api, "server.projectTrust", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* ServerAuth.Config
    // A paired session can use the service but cannot authorize running code supplied by a project.
    const approver = Effect.gen(function* () {
      if (yield* InteractivePrompt.ProjectTrustHost) return true
      if (Option.isNone(auth.password) || !auth.password.value) return false
      const request = yield* HttpServerRequest.HttpServerRequest
      const credentials = yield* credentialFromRequest(request)
      return ServerAuth.authorized(credentials, auth) && Redacted.value(credentials.password) === auth.password.value
    })
    const locations = yield* LocationServiceMap.Service
    const bus = yield* Bus.Service
    const authorize = Effect.gen(function* () {
      if (!(yield* approver))
        return yield* new ForbiddenError({ message: "Project trust requires the server password." })
      return yield* ProjectTrust.Service
    })
    const unavailable = () => Effect.fail(new ServiceUnavailableError({ message: "Project trust is unavailable." }))
    // A restart closes terminals and answers open questions with a refusal, so leave out every Location of the repository
    // that keeps running the way it does.
    const reload = Effect.fn("ProjectTrust.reload")(function* (root: AbsolutePath) {
      const found = yield* Effect.forEach(yield* locations.keys, (ref) =>
        Effect.gen(function* () {
          const instances = yield* Effect.filter(
            (yield* locations.cachedContexts(ref)).map((context) => Context.get(context, ProjectTrust.Service)),
            (trust) =>
              trust.root.pipe(
                Effect.map((key) => key === root),
                Effect.orElseSucceed(() => false),
              ),
          )
          if (!instances.length) return []
          return [{ ref, outdated: Option.isSome(yield* Effect.findFirst(instances, (trust) => trust.outdated)) }]
        }).pipe(Effect.scoped),
      )
      const matching = found.flat()
      const directories = new Set(matching.filter((item) => item.outdated).map((item) => item.ref.directory))
      yield* locations
        .reloadMatching((ref) => directories.has(ref.directory))
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to reopen a project after recording trust", { cause }),
          ),
        )
      yield* Effect.forEach(
        matching,
        (item) => bus.publish(LocationEvent.ProjectTrustUpdated, {}, { location: item.ref }),
        { discard: true },
      )
      return HttpApiSchema.NoContent.make()
    })
    return handlers
      .handle("projectTrust.get", () =>
        response(
          Effect.gen(function* () {
            const trust = yield* ProjectTrust.Service
            const report = yield* trust.inspect
            return { ...report, available: report.available && (yield* approver) }
          }),
        ),
      )
      .handle("projectTrust.decide", ({ payload, request }) =>
        authorize.pipe(
          Effect.flatMap((trust) =>
            Effect.gen(function* () {
              if (payload.decision === "trusted" && !(yield* InteractivePrompt.ProjectTrustHost)) {
                const proof = request.headers[InteractivePrompt.header]
                const url = new URL(request.url, "http://localhost")
                if (!proof || !(yield* InteractivePrompt.verifiedBody(request, url.pathname + url.search, proof))) {
                  // Reopening never writes a decision. The fresh Location reads the current files and decision again.
                  const report = yield* trust.inspect
                  if (report.fingerprint !== payload.fingerprint) return yield* new ProjectTrust.Changed()
                  if (report.state === "plain" || report.state === "trusted") return yield* trust.root
                  return yield* new ForbiddenError({
                    message: "Approve the project in a local terminal with jollicode trust.",
                  })
                }
              }
              return yield* trust.decide(payload.fingerprint, payload.decision)
            }),
          ),
          Effect.catchTags({
            "ProjectTrust.Changed": () =>
              Effect.fail(new ConflictError({ message: "Project files changed. Review the current list." })),
            "ProjectTrust.Unavailable": unavailable,
          }),
          Effect.flatMap(reload),
        ),
      )
      .handle("projectTrust.revoke", () =>
        authorize.pipe(
          Effect.flatMap((trust) => trust.revoke),
          Effect.catchTag("ProjectTrust.Unavailable", unavailable),
          Effect.flatMap(reload),
        ),
      )
  }),
)
