import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionSaved } from "@opencode/core/permission/saved"
import { Session } from "@opencode/core/session"
import { Effect } from "effect"
import { HttpApiBuilder, HttpApiSchema } from "effect/http-api"
import { Api } from "../api"
import { ConflictError, PermissionNotFoundError, PermissionSavedNotFoundError } from "@opencode/protocol/errors"
import { locationErrors, response, sessionInfo } from "../location"
import { missingSession } from "./session-error"
import { SessionFeedback } from "@opencode/core/session/feedback"
import { InteractivePrompt } from "../interactive-prompt"

function missingRequest(id: Permission.ID) {
  return new PermissionNotFoundError({ requestID: id, message: `Permission request not found: ${id}` })
}

export const PermissionHandler = HttpApiBuilder.group(Api, "server.permission", (handlers) =>
  Effect.gen(function* () {
    const instances = yield* Instance.Service
    const sessions = yield* Session.Service
    const requireOwnedRequest = Effect.fnUntraced(function* (
      sessionID: Permission.Request["sessionID"],
      requestID: Permission.ID,
    ) {
      const permission = yield* Permission.Service
      const request = yield* permission.get(requestID)
      if (!request || request.sessionID !== sessionID) return yield* missingRequest(requestID)
      return { permission, request }
    })

    return handlers
      .handle(
        "permission.request.list",
        Effect.fn(function* () {
          const permission = yield* Permission.Service
          return yield* response(permission.list())
        }),
      )
      .handle(
        "session.permission.create",
        Effect.fn(function* (ctx) {
          const permission = yield* Permission.Service
          return {
            data: yield* permission
              .ask({
                id: ctx.payload.id,
                sessionID: ctx.params.sessionID,
                action: ctx.payload.action,
                resources: ctx.payload.resources,
                save: ctx.payload.save,
                metadata: ctx.payload.metadata,
                source: ctx.payload.source,
                agent: ctx.payload.agent,
              })
              .pipe(Effect.catchTag("Session.NotFoundError", missingSession)),
          }
        }),
      )
      .handle(
        "session.permission.list",
        Effect.fn(function* (ctx) {
          const session = yield* sessionInfo(sessions, ctx.params.sessionID)
          const requests = yield* Permission.Service.use((permission) =>
            permission.forSession(ctx.params.sessionID),
          ).pipe(instances.provide(session), locationErrors)
          return { data: requests }
        }),
      )
      .handle(
        "session.permission.get",
        Effect.fn(function* (ctx) {
          const owned = yield* requireOwnedRequest(ctx.params.sessionID, ctx.params.requestID)
          return { data: owned.request }
        }),
      )
      .handle(
        "session.permission.reply",
        Effect.fn(function* (ctx) {
          const owned = yield* requireOwnedRequest(ctx.params.sessionID, ctx.params.requestID)
          const requestID = ctx.params.requestID
          const unavailable = () =>
            new ConflictError({
              resource: requestID,
              message: "This request requires a supported interactive confirmation interface.",
            })
          const proof = ctx.request.headers[InteractivePrompt.header]
          const reply =
            proof === undefined
              ? owned.permission.reply({ requestID, reply: ctx.payload.decision, message: ctx.payload.message })
              : Effect.gen(function* () {
                  const path = `/api/session/${encodeURIComponent(ctx.params.sessionID)}/permission/${encodeURIComponent(requestID)}/reply`
                  if (!(yield* InteractivePrompt.verifiedBody(ctx.request, path, proof))) return yield* unavailable()
                  if (ctx.payload.decision === "reject")
                    return yield* owned.permission
                      .reply({ requestID, reply: "reject", message: ctx.payload.message })
                      .pipe(Effect.provideService(SessionFeedback.Interactive, true))
                  if (ctx.payload.decision !== "once" || ctx.payload.message !== undefined) return yield* unavailable()
                  const interaction = yield* owned.permission.interaction(requestID)
                  return yield* interaction.approve
                })
          yield* reply.pipe(
            Effect.catchTags({
              "Permission.NotFoundError": () => missingRequest(requestID),
              "Permission.ConfirmationRequiredError": unavailable,
              "Permission.BlockedError": (error) => new ConflictError({ resource: requestID, message: error.message }),
              "Permission.ConfirmationChangedError": () =>
                new ConflictError({
                  resource: requestID,
                  message: "The confirmation has changed. Reject this request and review a new confirmation.",
                }),
            }),
          )
          return HttpApiSchema.NoContent.make()
        }),
      )
      .handle(
        "permission.saved.list",
        Effect.fn(function* (ctx) {
          const location = yield* Location.Service
          const saved = yield* PermissionSaved.Service
          return {
            data: yield* saved.list({
              projectID: ctx.query.projectID ?? location.project.id,
            }),
          }
        }),
      )
      .handle(
        "permission.saved.update",
        Effect.fn(function* (ctx) {
          const saved = yield* PermissionSaved.Service
          return {
            data: yield* saved
              .update({ id: ctx.params.id, action: ctx.payload.action, resource: ctx.payload.resource })
              .pipe(
                Effect.catchTags({
                  "PermissionSaved.NotFoundError": (error) =>
                    new PermissionSavedNotFoundError({
                      id: error.id,
                      message: `Saved permission not found: ${error.id}`,
                    }),
                  "PermissionSaved.ConflictError": (error) =>
                    new ConflictError({
                      resource: error.id,
                      message: `A saved permission already allows ${error.action} for ${error.resource}`,
                    }),
                }),
              ),
          }
        }),
      )
      .handle(
        "permission.saved.remove",
        Effect.fn(function* (ctx) {
          const saved = yield* PermissionSaved.Service
          yield* saved.remove(ctx.params.id)
          return HttpApiSchema.NoContent.make()
        }),
      )
  }),
)
