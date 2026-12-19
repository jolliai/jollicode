import { Jolli } from "@opencode/schema/jolli"
import { Location } from "@opencode/schema/location"
import { PositiveInt } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { Context, Schema, SchemaGetter, Struct } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, OpenApi } from "effect/http-api"
import { ForbiddenError, InvalidCursorError, InvalidRequestError, LocationNotFoundError } from "../errors.js"

const root = "/api/experimental/jolli"
const chatParams = { chatID: Jolli.GroupChatID }
const integer = Schema.NumberFromString.pipe(Schema.decodeTo(PositiveInt))
const binary = Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array())
const BooleanFromString = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(Schema.Boolean, {
    decode: SchemaGetter.transform((value) => value === "true"),
    encode: SchemaGetter.transform((value): "true" | "false" => (value ? "true" : "false")),
  }),
)

/** A raw attachment or voice route found the Jolli account signed out, or Jolli refused its credential. */
export class GroupChatSignedOutError extends Schema.TaggedError<GroupChatSignedOutError>()(
  "JolliGroupChatSignedOutError",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

/**
 * A raw attachment or voice route could not complete: Jolli refused the request or could not be reached.
 * `upstreamStatus` is Jolli's HTTP status when it answered; local account changes carry only `code: account_changed`.
 * Attachment and voice refusals share the same declared errors; successful voice responses remain streamed.
 */
export class GroupChatUpstreamError extends Schema.TaggedError<GroupChatUpstreamError>()(
  "JolliGroupChatUpstreamError",
  { message: Schema.String, code: Schema.optional(Schema.String), upstreamStatus: Schema.optional(Schema.Int) },
  { httpApiStatus: 502 },
) {}

// JSON routes answer business outcomes in the body's `status`; the raw routes cannot, so they fail with these.
const rawErrors = [ForbiddenError, InvalidRequestError, GroupChatSignedOutError, GroupChatUpstreamError]

// Match the native Session HTTP contract: workspace placement stays internal to Core.
const PublicSession = Schema.Struct({
  ...Struct.omit(Session.Info.fields, ["location"]),
  location: Location.PublicRef,
}).annotate({ identifier: "Session.Info" })

const StartResult = Schema.Union([
  Schema.Struct({
    ...Jolli.StartResult.members[0].fields,
    session: PublicSession,
  }),
  Jolli.StartResult.members[1],
  Jolli.StartResult.members[2],
]).annotate({ identifier: "Jolli.StartResult" })

export const makeJolliGroup = <I extends HttpApiMiddleware.AnyId, S>(sessionLocationMiddleware: Context.Key<I, S>) =>
  HttpApiGroup.make("server.jolli")
    .add(
      HttpApiEndpoint.get("policy.get", `${root}/policy`, {
        success: Jolli.ServicePolicy,
      }).annotateMerge(
        documentation(
          "policy.get",
          "Read whether this service was started as a managed Jolli service, and its policy version",
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get("toolActivity.notice.get", `${root}/tool-activity/notice`, {
        query: Jolli.ToolActivityNoticeQuery,
        success: Jolli.ToolActivityNotice,
        error: ForbiddenError,
      }).annotateMerge(
        documentation(
          "toolActivity.notice.get",
          "Read whether the school activity notice for a course's org still has to be shown",
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post("toolActivity.notice.acknowledge", `${root}/tool-activity/notice`, {
        payload: Jolli.ToolActivityNoticeAcknowledgement,
        success: Jolli.ToolActivityNoticeAcknowledged,
        error: ForbiddenError,
      }).annotateMerge(
        documentation("toolActivity.notice.acknowledge", "Record that the student saw the school activity notice"),
      ),
    )
    .add(
      HttpApiEndpoint.get("course.list", `${root}/course`, {
        query: Schema.Struct({ fresh: BooleanFromString.pipe(Schema.optional) }),
        success: Jolli.Catalog,
        error: ForbiddenError,
      }).annotateMerge(documentation("course.list", "List Jolli courses and assistants")),
    )
    .add(
      HttpApiEndpoint.post("session.start", `${root}/session`, {
        payload: Jolli.StartPayload,
        success: StartResult,
        error: [ForbiddenError, InvalidRequestError, LocationNotFoundError],
      })
        .annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
        .annotateMerge(documentation("session.start", "Start a Jolli course session")),
    )
    .add(
      HttpApiEndpoint.get("session.list", `${root}/session`, {
        query: Schema.Struct({
          courseId: Schema.String.annotate({ description: "The course, as the catalogue names it." }),
          archived: BooleanFromString.pipe(Schema.optional),
          search: Schema.String.pipe(Schema.optional).annotate({ description: "Title contains, case-insensitive." }),
          limit: integer.pipe(Schema.optional),
          cursor: Schema.String.pipe(Schema.optional).annotate({ description: "`cursor.next` of the previous page." }),
        }),
        success: Schema.Struct({
          data: Schema.Array(PublicSession),
          cursor: Schema.Struct({ next: Schema.String.pipe(Schema.optional) }),
        }).annotate({ identifier: "Jolli.SessionsResponse" }),
        error: [ForbiddenError, InvalidCursorError],
      }).annotateMerge(documentation("session.list", "List one Jolli course's root sessions, newest first")),
    )
    .add(
      HttpApiEndpoint.get("session.get", `${root}/session/:sessionID`, {
        params: { sessionID: Session.ID },
        success: Jolli.SessionState,
        error: ForbiddenError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(documentation("session.get", "Read the Jolli session opener")),
    )
    .add(
      HttpApiEndpoint.get("share.get", `${root}/session/:sessionID/share`, {
        params: { sessionID: Session.ID },
        success: Jolli.SessionShare,
        error: ForbiddenError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(documentation("share.get", "Read Jolli session sharing")),
    )
    .add(
      HttpApiEndpoint.get("share.readers", `${root}/session/:sessionID/share/readers`, {
        params: { sessionID: Session.ID },
        success: Jolli.SessionShare,
        error: ForbiddenError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(documentation("share.readers", "Read Jolli session readers")),
    )
    .add(
      HttpApiEndpoint.post("share.add", `${root}/session/:sessionID/share`, {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ subject: Jolli.ShareSubject }),
        success: Jolli.SessionShare,
        error: ForbiddenError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(documentation("share.add", "Share a Jolli session")),
    )
    .add(
      HttpApiEndpoint.delete("share.remove", `${root}/session/:sessionID/share/:subject`, {
        params: { sessionID: Session.ID, subject: Schema.String },
        success: Jolli.SessionShare,
        error: ForbiddenError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(documentation("share.remove", "Remove a Jolli session reader")),
    )
    .add(
      HttpApiEndpoint.post("reference.read", `${root}/reference`, {
        payload: Jolli.ReferenceRequest,
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("reference.read", "Read a Jolli reference")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.list", `${root}/group-chat`, {
        query: Schema.Struct({ courseId: Schema.String.pipe(Schema.optional) }),
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.list", "List Jolli group chats")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.get", `${root}/group-chat/:chatID`, {
        params: chatParams,
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.get", "Open a Jolli group chat")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.create", `${root}/course/:courseId/group-chat`, {
        params: { courseId: Schema.String },
        payload: Schema.Struct(Struct.omit(Jolli.GroupChatCreate.fields, ["courseId"])),
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.create", "Create a Jolli group chat")),
    )
    .add(
      HttpApiEndpoint.post(
        "groupChat.openTask",
        `${root}/course/:courseId/assignment/:assignmentId/task/:partId/group-chat`,
        {
          params: {
            courseId: Schema.String,
            assignmentId: Schema.String.annotate({
              description: "The assignment, as the course-task picker names it: in the course's org.",
            }),
            partId: Schema.String.annotate({
              description: "The task, as the course-task picker names it: in the course's org.",
            }),
          },
          success: Jolli.GroupChatAnswer,
          error: ForbiddenError,
        },
      ).annotateMerge(
        documentation(
          "groupChat.openTask",
          "Open the group's Jolli task chat at a Jolli Code task, creating it the first time",
        ),
      ),
    )
    .add(
      HttpApiEndpoint.get("groupChat.people", `${root}/course/:courseId/group-chat/people`, {
        params: { courseId: Schema.String },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.people", "List people who can join a Jolli group chat")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.materials", `${root}/course/:courseId/material`, {
        params: { courseId: Schema.String },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.materials", "Read Jolli course materials")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.post", `${root}/group-chat/:chatID/messages`, {
        params: chatParams,
        payload: Jolli.GroupChatPost,
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.post", "Post a Jolli group chat message")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.sharedSession.get", `${root}/group-chat/:chatID/shared-session/:sharedSessionID`, {
        params: { ...chatParams, sharedSessionID: Jolli.SharedSessionID },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(
        documentation(
          "groupChat.sharedSession.get",
          "Read a classmate's session through a card in a Jolli group chat, read only",
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post("groupChat.card.withdraw", `${root}/group-chat/:chatID/cards/:messageId/withdraw`, {
        params: { ...chatParams, messageId: integer },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(
        documentation(
          "groupChat.card.withdraw",
          "Withdraw the reader's own shared-session card from a Jolli group chat",
        ),
      ),
    )
    .add(
      HttpApiEndpoint.post("groupChat.subscribe", `${root}/group-chat/subscribe`, {
        payload: Schema.Struct({ stream: Schema.String }),
        success: Jolli.GroupChatAnswer,
        error: [ForbiddenError, InvalidRequestError],
      }).annotateMerge(documentation("groupChat.subscribe", "Subscribe this event stream to Jolli group chats")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.unsubscribe", `${root}/group-chat/unsubscribe`, {
        payload: Schema.Struct({ stream: Schema.String }),
        success: Jolli.GroupChatAnswer,
        error: [ForbiddenError, InvalidRequestError],
      }).annotateMerge(documentation("groupChat.unsubscribe", "Stop relaying Jolli group chats to this event stream")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.watch", `${root}/group-chat/:chatID/watch`, {
        params: chatParams,
        payload: Schema.Struct({ stream: Schema.String, active: Schema.Boolean }),
        success: Jolli.GroupChatAnswer,
        error: [ForbiddenError, InvalidRequestError],
      }).annotateMerge(documentation("groupChat.watch", "Watch a Jolli group chat on a subscribed event stream")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.cancel", `${root}/group-chat/:chatID/cancel`, {
        params: chatParams,
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.cancel", "Cancel the active Jolli group chat answer")),
    )
    .add(
      HttpApiEndpoint.patch("groupChat.rename", `${root}/group-chat/:chatID`, {
        params: chatParams,
        payload: Schema.Struct({ title: Schema.String }),
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.rename", "Rename a Jolli group chat")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.addPeople", `${root}/group-chat/:chatID/participants`, {
        params: chatParams,
        payload: Schema.Struct({ userIds: Schema.Array(PositiveInt) }),
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.addPeople", "Add Jolli group chat participants")),
    )
    .add(
      HttpApiEndpoint.delete("groupChat.removePerson", `${root}/group-chat/:chatID/participants/:userId`, {
        params: { ...chatParams, userId: integer },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.removePerson", "Remove a Jolli group chat participant")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.read", `${root}/group-chat/:chatID/read`, {
        params: chatParams,
        payload: Schema.Struct({ seq: Schema.Int }),
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.read", "Mark a Jolli group chat as read")),
    )
    .add(
      HttpApiEndpoint.put("groupChat.target", `${root}/group-chat/:chatID/composer-target`, {
        params: chatParams,
        payload: Jolli.GroupChatTarget,
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.target", "Set the Jolli group chat composer target")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.features", `${root}/group-chat/:chatID/features`, {
        params: chatParams,
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.features", "Read Jolli group chat features")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.share.get", `${root}/group-chat/:chatID/share`, {
        params: chatParams,
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.share.get", "Read Jolli group chat sharing")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.share.add", `${root}/group-chat/:chatID/share`, {
        params: chatParams,
        payload: Schema.Struct({
          subject: Schema.Union([PositiveInt, Schema.Literal("everyone"), Schema.Struct({ groupId: PositiveInt })]),
        }),
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.share.add", "Share a Jolli group chat")),
    )
    .add(
      HttpApiEndpoint.delete("groupChat.share.remove", `${root}/group-chat/:chatID/share/:subject`, {
        params: { ...chatParams, subject: Schema.String },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.share.remove", "Remove a Jolli group chat reader")),
    )
    .add(
      HttpApiEndpoint.delete("groupChat.share.removeGroup", `${root}/group-chat/:chatID/share/groups/:groupId`, {
        params: { ...chatParams, groupId: integer },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.share.removeGroup", "Remove a Jolli group chat reader group")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.attachment.status", `${root}/group-chat/:chatID/attachment/:attachmentId`, {
        params: { ...chatParams, attachmentId: integer },
        success: Jolli.GroupChatAnswer,
        error: ForbiddenError,
      }).annotateMerge(documentation("groupChat.attachment.status", "Read Jolli attachment processing status")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.attachment.upload", `${root}/group-chat/:chatID/attachment`, {
        params: chatParams,
        headers: Schema.Struct({ "x-filename": Schema.String, "x-file-size": Schema.String }),
        payload: binary,
        success: Schema.Json,
        error: rawErrors,
      }).annotateMerge(documentation("groupChat.attachment.upload", "Upload a Jolli group chat attachment")),
    )
    .add(
      HttpApiEndpoint.get(
        "groupChat.attachment.download",
        `${root}/group-chat/:chatID/attachment/:attachmentId/content`,
        {
          params: { ...chatParams, attachmentId: integer },
          query: Schema.Struct({ filename: Schema.String }),
          success: binary,
          error: rawErrors,
        },
      ).annotateMerge(documentation("groupChat.attachment.download", "Download a Jolli group chat attachment")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.voice.transcribe", `${root}/group-chat/:chatID/voice/transcription`, {
        params: chatParams,
        headers: Schema.Struct({
          "x-request-id": Schema.String.pipe(Schema.optional),
          "x-voice-session": Schema.String.pipe(Schema.optional),
          "x-voice-locale": Schema.String.pipe(Schema.optional),
        }),
        payload: binary,
        success: Schema.Json,
        error: rawErrors,
      }).annotateMerge(documentation("groupChat.voice.transcribe", "Transcribe audio for a Jolli group chat")),
    )
    .add(
      HttpApiEndpoint.get("groupChat.voice.poll", `${root}/group-chat/:chatID/voice/transcription/:requestId`, {
        params: { ...chatParams, requestId: Schema.String },
        success: Schema.Json,
        error: rawErrors,
      }).annotateMerge(documentation("groupChat.voice.poll", "Read Jolli transcription progress")),
    )
    .add(
      HttpApiEndpoint.post("groupChat.voice.readAloud", `${root}/group-chat/:chatID/voice/read-aloud`, {
        params: chatParams,
        payload: Schema.Struct({
          messageId: PositiveInt,
          segment: Schema.Int,
          narrationVersion: Schema.String.pipe(Schema.optional),
        }),
        success: binary,
        error: rawErrors,
      }).annotateMerge(documentation("groupChat.voice.readAloud", "Read a Jolli group chat message aloud")),
    )
    .add(
      HttpApiEndpoint.delete("groupChat.voice.release", `${root}/group-chat/:chatID/voice/session`, {
        params: chatParams,
        headers: Schema.Struct({ "x-voice-session": Schema.String.pipe(Schema.optional) }),
        success: Schema.Json,
        error: rawErrors,
      }).annotateMerge(documentation("groupChat.voice.release", "Release a Jolli voice session")),
    )
    .annotateMerge(OpenApi.annotations({ title: "jolli" }))

function documentation(identifier: string, summary: string) {
  return OpenApi.annotations({
    identifier: `experimental.jolli.${identifier}`,
    summary,
    description: `${summary}. Experimental: may change without compatibility guarantees.`,
  })
}
