import { Flag } from "@opencode/core/flag"
import { Isolation } from "@opencode/core/isolation"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { JolliApi } from "@opencode/core/plugin/jolli/http-api"
import { JolliApiError } from "@opencode/core/plugin/jolli/api"
import { groupChatFailure } from "@opencode/core/plugin/jolli/group-chat"
import { JolliGroupChatApi } from "@opencode/core/plugin/jolli/group-chat-api"
import { JolliToolActivity } from "@opencode/core/plugin/jolli/tool-activity"
import { ForbiddenError, InvalidCursorError, InvalidRequestError } from "@opencode/protocol/errors"
import { GroupChatSignedOutError, GroupChatUpstreamError } from "@opencode/protocol/groups/jolli"
import { Jolli } from "@opencode/schema/jolli"
import { Global } from "@opencode/util/global"
import { Effect, Option, Schema, Stream } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { JolliGroupChatExtension } from "../jolli-group-chat-extension"
import { locationErrors } from "../location"

/**
 * Course catalogues and group chats follow the account, so they read the global configuration. Course sessions follow
 * their directory, like Core's own admission checks, so they read the target or Session Location. `where` names that
 * layer in the 403 so a project that turns a flag off is not mistaken for a disabled build.
 */
const requireFlags = (where: string, ...keys: Flag.Key[]) =>
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    yield* Effect.forEach(
      keys,
      (key) =>
        flags
          .enabled(key)
          .pipe(
            Effect.flatMap((enabled) =>
              enabled
                ? Effect.void
                : new ForbiddenError({ message: `Enable the ${key} flag ${where} to use this endpoint.` }),
            ),
          ),
      { discard: true },
    )
  })

const streamNotFound = () =>
  new InvalidRequestError({
    message: "No subscribed event stream has this ID",
    kind: "stream_not_found",
    field: "stream",
  })
/**
 * The raw attachment and voice routes cannot answer a business outcome in a JSON body, so their failures become the
 * route's declared errors: signed out, a request Jolli rejected as invalid, or any other Jolli failure.
 */
const rawFailure = (error: unknown) => {
  const answer = groupChatFailure(error)
  if (answer.status === "signed-out") return new GroupChatSignedOutError({ message: "Sign in to Jolli again" })
  if (error instanceof JolliApiError && error.status === 400)
    return new InvalidRequestError({
      message: "Jolli rejected the request",
      ...(answer.code ? { kind: answer.code } : {}),
    })
  return new GroupChatUpstreamError({
    message: "Group chat request failed",
    ...(answer.code ? { code: answer.code } : {}),
    ...(error instanceof JolliApiError && error.responseStatus !== undefined
      ? { upstreamStatus: error.responseStatus }
      : {}),
  })
}

const voiceResponse = Effect.fnUntraced(function* (response: Response) {
  if (response.ok) return HttpServerResponse.fromWeb(response)
  // Typed errors replace the gateway body, while retry and voice metadata still reach the caller.
  const headers = Object.fromEntries(
    [
      "retry-after",
      "x-voice-narration-version",
      "x-voice-segment-count",
      "access-control-expose-headers",
      "cache-control",
    ].flatMap((name) => {
      const value = response.headers.get(name)
      return value === null ? [] : [[name, value]]
    }),
  )
  yield* HttpEffect.appendPreResponseHandler((_request, output) =>
    Effect.succeed(HttpServerResponse.setHeaders(output, headers)),
  )
  const body = response.body
  const text = body
    ? yield* Stream.fromReadableStream({ evaluate: () => body, onError: (error) => error }).pipe(
        Stream.decodeText(),
        Stream.mkString,
        Effect.mapError(rawFailure),
      )
    : ""
  const detail = Option.getOrUndefined(
    Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Struct({ code: Schema.optional(Schema.String), error: Schema.optional(Schema.String) }),
      ),
    )(text),
  )
  return yield* rawFailure(
    new JolliApiError({
      path: "voice",
      status: response.status,
      responseStatus: response.status,
      code: detail?.code ?? (detail?.error && /^[a-z][a-z0-9_]*$/.test(detail.error) ? detail.error : undefined),
      message: "Voice request failed",
    }),
  )
})

const subjectOf = (value: string) =>
  value === Jolli.EVERYONE
    ? value
    : /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
      ? Number(value)
      : undefined

export const JolliHandler = HttpApiBuilder.group(Api, "server.jolli", (handlers) =>
  Effect.gen(function* () {
    const api = yield* JolliApi.Service
    const groups = yield* JolliGroupChatApi.Service
    const activity = yield* JolliToolActivity.Service
    const streams = yield* JolliGroupChatExtension.Service
    const global = yield* Global.Service
    const locations = yield* LocationServiceMap.Service
    const base = Location.Ref.make({ directory: AbsolutePath.make(global.config) })
    const globalFlags = (...keys: Flag.Key[]) =>
      requireFlags("in the global configuration", ...keys).pipe(
        Effect.provide(locations.get(base)),
        Effect.mapError((error) =>
          error instanceof ForbiddenError
            ? error
            : new ForbiddenError({ message: "Jolli base configuration is unavailable" }),
        ),
      )
    const sessionFlags = requireFlags("for this Session's directory", "jolli_login", "jolli_session")
    const group = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      globalFlags("jolli_login", "jolli_group_chat").pipe(Effect.andThen(operation))
    const voice = (
      request: HttpServerRequest.HttpServerRequest,
      id: Jolli.GroupChatID,
      operation: "transcription" | "poll" | "read-aloud" | "release",
      requestId?: string,
    ) =>
      group(
        Effect.gen(function* () {
          const web = yield* HttpServerRequest.toWeb(request).pipe(
            Effect.mapError(() => new InvalidRequestError({ message: "Invalid voice request" })),
          )
          return yield* groups
            .voice(id, web, operation, requestId)
            .pipe(Effect.mapError(rawFailure), Effect.flatMap(voiceResponse))
        }),
      )
    const invalid = (error: JolliApi.InvalidRequest) => new InvalidRequestError({ message: error.message })
    // Frozen at startup with the rest of the isolation decision, before configuration or plugins load.
    const policy = {
      managed: Isolation.managed(yield* Isolation.Service),
      policyVersion: Jolli.MANAGED_POLICY_VERSION,
    }
    return handlers
      .handle("policy.get", () => Effect.succeed(policy))
      // Answered from the global reporter, which never waits for plugins and never fails; the settings read behind a
      // stale notice is capped at two seconds there. Sign-in follows the account, as the course list does.
      .handle("toolActivity.notice.get", (ctx) =>
        globalFlags("jolli_login").pipe(
          Effect.andThen(activity.notice(JolliToolActivity.orgOfCourse(ctx.query.courseId))),
        ),
      )
      .handle("toolActivity.notice.acknowledge", (ctx) =>
        globalFlags("jolli_login").pipe(
          Effect.andThen(
            activity.acknowledge(
              JolliToolActivity.orgOfCourse(ctx.payload.courseId),
              ctx.payload.version,
              ctx.payload.signIn,
            ),
          ),
          Effect.map((acknowledged) => ({ acknowledged })),
        ),
      )
      .handle("course.list", (ctx) => globalFlags("jolli_login").pipe(Effect.andThen(api.catalog(ctx.query))))
      // Sessions of every directory, as the catalogue is: the course list reads sign-in in the global configuration.
      .handle("session.list", (ctx) =>
        globalFlags("jolli_login").pipe(
          Effect.andThen(api.sessions(ctx.query)),
          Effect.map((page) => ({ data: page.data, cursor: { next: page.next } })),
          Effect.catchTag("Session.InvalidListCursorError", (error) => new InvalidCursorError({ message: error.message })),
        ),
      )
      .handle("session.start", (ctx) =>
        Effect.gen(function* () {
          const location = ctx.payload.location ?? { directory: AbsolutePath.make(process.cwd()) }
          yield* requireFlags("for the target directory", "jolli_login", "jolli_session").pipe(
            Effect.provide(locations.get(location)),
            locationErrors,
          )
          return yield* api
            .start({ ...ctx.payload, location })
            .pipe(Effect.catchTag("JolliApi.InvalidRequest", invalid), locationErrors)
        }),
      )
      .handle("session.get", (ctx) => sessionFlags.pipe(Effect.andThen(api.state(ctx.params.sessionID))))
      .handle("share.get", (ctx) =>
        sessionFlags.pipe(Effect.andThen(api.share({ sessionID: ctx.params.sessionID, operation: "get" }))),
      )
      .handle("share.readers", (ctx) =>
        sessionFlags.pipe(Effect.andThen(api.share({ sessionID: ctx.params.sessionID, operation: "readers" }))),
      )
      .handle("share.add", (ctx) =>
        sessionFlags.pipe(
          Effect.andThen(
            api.share({ sessionID: ctx.params.sessionID, operation: "add", subject: ctx.payload.subject }),
          ),
        ),
      )
      .handle("share.remove", (ctx) =>
        sessionFlags.pipe(
          Effect.andThen(
            api.share({ sessionID: ctx.params.sessionID, operation: "remove", subject: subjectOf(ctx.params.subject) }),
          ),
        ),
      )
      .handle("reference.read", (ctx) =>
        globalFlags("jolli_login", "jolli_session").pipe(Effect.andThen(groups.reference(ctx.payload))),
      )
      .handle("groupChat.list", (ctx) => group(groups.list(ctx.query.courseId)))
      .handle("groupChat.get", (ctx) => group(groups.get(ctx.params.chatID)))
      .handle("groupChat.create", (ctx) => group(groups.create({ ...ctx.payload, courseId: ctx.params.courseId })))
      .handle("groupChat.openTask", (ctx) =>
        group(groups.openTask(ctx.params.courseId, ctx.params.assignmentId, ctx.params.partId)),
      )
      .handle("groupChat.people", (ctx) => group(groups.people(ctx.params.courseId)))
      .handle("groupChat.materials", (ctx) => group(groups.materials(ctx.params.courseId)))
      .handle("groupChat.post", (ctx) => group(groups.post(ctx.params.chatID, ctx.payload)))
      // Read fresh on every call, and mapped on its own: a card the reader can't read never loses them the chat.
      .handle("groupChat.sharedSession.get", (ctx) =>
        group(groups.sharedSession(ctx.params.chatID, ctx.params.sharedSessionID)),
      )
      .handle("groupChat.card.withdraw", (ctx) =>
        group(groups.action(ctx.params.chatID, { type: "withdraw", messageId: ctx.params.messageId })),
      )
      .handle("groupChat.subscribe", (ctx) =>
        group(
          streams
            .subscribe(ctx.payload.stream)
            .pipe(Effect.flatMap((found) => (found ? Effect.succeed({ status: "ok" as const }) : streamNotFound()))),
        ),
      )
      .handle("groupChat.unsubscribe", (ctx) =>
        group(
          streams
            .unsubscribe(ctx.payload.stream)
            .pipe(Effect.flatMap((found) => (found ? Effect.succeed({ status: "ok" as const }) : streamNotFound()))),
        ),
      )
      .handle("groupChat.watch", (ctx) =>
        group(
          Effect.gen(function* () {
            const watched = yield* streams
              .watch(ctx.payload.stream, ctx.params.chatID, ctx.payload.active)
              .pipe(Effect.catch((error) => Effect.succeed(groupChatFailure(error))))
            if (typeof watched !== "boolean") return watched
            if (!watched) return yield* streamNotFound()
            return { status: "ok" as const }
          }),
        ),
      )
      .handle("groupChat.cancel", (ctx) => group(groups.action(ctx.params.chatID, { type: "cancel" })))
      .handle("groupChat.rename", (ctx) => group(groups.action(ctx.params.chatID, { type: "rename", ...ctx.payload })))
      .handle("groupChat.addPeople", (ctx) => group(groups.action(ctx.params.chatID, { type: "add", ...ctx.payload })))
      .handle("groupChat.removePerson", (ctx) =>
        group(groups.action(ctx.params.chatID, { type: "remove", userId: ctx.params.userId })),
      )
      .handle("groupChat.read", (ctx) => group(groups.action(ctx.params.chatID, { type: "read", ...ctx.payload })))
      .handleRaw("groupChat.target", (ctx) =>
        group(
          Effect.gen(function* () {
            const text = yield* ctx.request.text.pipe(
              Effect.mapError(() => new InvalidRequestError({ message: "Invalid composer target" })),
            )
            const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Jolli.GroupChatTarget))(
              text.trim() || "{}",
            ).pipe(Effect.mapError(() => new InvalidRequestError({ message: "Invalid composer target" })))
            return HttpServerResponse.jsonUnsafe(
              yield* groups.action(ctx.params.chatID, { type: "target", ...payload }),
            )
          }),
        ),
      )
      .handle("groupChat.features", (ctx) => group(groups.features(ctx.params.chatID)))
      .handle("groupChat.share.get", (ctx) => group(groups.shares(ctx.params.chatID)))
      .handle("groupChat.share.add", (ctx) => group(groups.changeShare(ctx.params.chatID, ctx.payload.subject, false)))
      .handle("groupChat.share.remove", (ctx) =>
        group(
          subjectOf(ctx.params.subject) === undefined
            ? Effect.succeed({ status: "refused" as const, httpStatus: 400 })
            : groups.changeShare(ctx.params.chatID, subjectOf(ctx.params.subject)!, true),
        ),
      )
      .handle("groupChat.share.removeGroup", (ctx) =>
        group(groups.changeShare(ctx.params.chatID, { groupId: ctx.params.groupId }, true)),
      )
      .handle("groupChat.attachment.status", (ctx) =>
        group(groups.attachmentStatus(ctx.params.chatID, ctx.params.attachmentId)),
      )
      .handleRaw("groupChat.attachment.upload", (ctx) =>
        group(
          Effect.gen(function* () {
            const web = yield* HttpServerRequest.toWeb(ctx.request).pipe(
              Effect.mapError(() => new InvalidRequestError({ message: "Invalid attachment request" })),
            )
            return HttpServerResponse.fromWeb(
              yield* groups.upload(ctx.params.chatID, web).pipe(Effect.mapError(rawFailure)),
            )
          }),
        ),
      )
      .handleRaw("groupChat.attachment.download", (ctx) =>
        group(
          Effect.gen(function* () {
            const web = yield* HttpServerRequest.toWeb(ctx.request).pipe(
              Effect.mapError(() => new InvalidRequestError({ message: "Invalid attachment request" })),
            )
            return HttpServerResponse.fromWeb(
              yield* groups
                .download(ctx.params.chatID, ctx.params.attachmentId, ctx.query.filename, web.signal)
                .pipe(Effect.mapError(rawFailure)),
            )
          }),
        ),
      )
      .handleRaw("groupChat.voice.transcribe", (ctx) => voice(ctx.request, ctx.params.chatID, "transcription"))
      .handleRaw("groupChat.voice.poll", (ctx) => voice(ctx.request, ctx.params.chatID, "poll", ctx.params.requestId))
      .handleRaw("groupChat.voice.readAloud", (ctx) => voice(ctx.request, ctx.params.chatID, "read-aloud"))
      .handleRaw("groupChat.voice.release", (ctx) => voice(ctx.request, ctx.params.chatID, "release"))
  }),
)
