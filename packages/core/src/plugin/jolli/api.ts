import { Duration, Effect, Schedule, Schema } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http"
import { App } from "../../app.js"
import { AIError, isRetryable } from "@opencode/ai/effect"
import { orgScopeHeaders } from "@opencode/jolli/org-scoped-id"
import { isJolliOriginAllowed, parseJolliUrl } from "@opencode/jolli/origin"
import { Jolli } from "@opencode/schema/jolli"
import { JOLLI_CODE_PARTICIPATION_HEADER, JOLLI_CODE_PARTICIPATION_VERSION } from "@opencode/jolli/coding-headers"
import type { EgressSessionQuery } from "@opencode/jolli/egress-step"
import type { JolliToolActivityEvent } from "@opencode/jolli/tool-activity-event"
import type { ChildReceipt } from "./egress-child-receipt.js"
import {
  JolliApiError,
  type GatewayRequest,
  type GatewayCredential,
  CourseListItem,
  MyCourses,
  CourseSkillChoice,
  CourseSkillReference,
  CourseAssistantChoice,
  AgentModelProvider,
  ConversationVisibility,
  ConversationDetail,
  OpenedConversation,
  StartedTaskSession,
  SpaceMember,
  StudentAssignmentList,
  StudentAssignment,
  HandInPreview,
  HandInResult,
  HandInChatPreview,
  SubmitChatsPreview,
  refusalOf,
  type SkillInvocationSource,
  ForkedSkillReference,
  EgressRules,
  EgressDeviceSet,
  EgressSessionMode,
  type CatalogModel,
  type HandInInput,
  type HandInChatInput,
  type SubmitChatsInput,
} from "@opencode/jolli/gateway-wire"

export {
  JolliApiError,
  failureOf,
  type GatewayRequest,
  scopedRequest,
  type GatewayCredential,
  CourseListItem,
  OrgRef,
  MyCourseListItem,
  MyCourses,
  CourseSkillChoice,
  CourseSkillReference,
  CourseAssistantChoice,
  AgentModel,
  AgentModelProvider,
  ConversationShareRow,
  ConversationVisibility,
  ConversationDetail,
  OpenedConversation,
  StartedTaskSession,
  SpaceMember,
  AssignmentTurnIn,
  AssignmentProgress,
  StudentAssignmentTask,
  StudentAssignmentListItem,
  StudentAssignmentList,
  StudentAssignmentAttempt,
  StudentAssignmentSubmission,
  StudentAssignmentAgentPart,
  StudentAssignmentOtherPart,
  StudentAssignmentPart,
  StudentAssignment,
  HandedInCommit,
  type ProjectReport,
  HandedInProject,
  SummaryDraft,
  HandInPreview,
  HandInResult,
  refusalOf,
  type SkillInvocationSource,
  ForkedSkillReference,
  EgressRegex,
  EgressWords,
  EgressRuleData,
  EgressVector,
  EgressRules,
  EgressDeviceSet,
  type CatalogModel,
  type HandInInput,
} from "@opencode/jolli/gateway-wire"

/**
 * Split a tenant base URL (`https://acme.jolli.ai` or `https://host/acme`) into the origin every
 * route is mounted on and the slug a path-based deployment carries in a header.
 *
 * ⚠ IT RE-CHECKS THE ALLOWLIST rather than trusting whoever stored the URL. A long-lived process
 * can be holding a value that was allowlisted when it was read and is not any more, and this
 * request carries the student's credential — same reason `exchange.ts` re-checks.
 */
export function gatewayRequest(baseUrl: string, credential: GatewayCredential): GatewayRequest | undefined {
  // The same tenant the model gateway accepts (JolliProviderConfig.gateway), so the directory never loads for an
  // account whose models could not be reached.
  const url = URL.parse(baseUrl)
  if (!url || url.username || url.password || url.search || url.hash) return undefined
  if (!isJolliOriginAllowed(baseUrl)) return undefined
  const tenant = parseJolliUrl(baseUrl)
  return {
    origin: tenant.origin,
    ...(tenant.tenantSlug ? { tenantSlug: tenant.tenantSlug } : {}),
    token: credential.token,
    identity: credential.identity,
  }
}

// ── The calls ───────────────────────────────────────────────────────────────────────────────────

const retry = Schedule.exponential(200).pipe(Schedule.jittered)

const get = Effect.fn("Jolli.get")(function* <A, I>(
  request: GatewayRequest,
  path: string,
  schema: Schema.Codec<A, I>,
  readRefusal = false,
  headers: Readonly<Record<string, string>> = {},
) {
  const http = HttpClient.filterStatusOk(
    (yield* HttpClient.HttpClient).pipe(
      HttpClient.retryTransient({ retryOn: "response-only", times: 2, schedule: retry }),
      HttpClient.retry({
        times: 2,
        schedule: retry,
        while: (error) =>
          HttpClient.isTransientError(error) &&
          !(
            HttpClientError.isHttpClientError(error) &&
            error.reason.cause instanceof AIError &&
            !isRetryable(error.reason.cause)
          ),
      }),
    ),
  )
  return yield* HttpClientRequest.get(new URL(path, request.origin).toString()).pipe(
    HttpClientRequest.bearerToken(request.token),
    HttpClientRequest.setHeader("User-Agent", yield* App.currentUserAgent),
    // The API is mounted on the origin, so a path-addressed tenant names itself in a header.
    request.tenantSlug ? HttpClientRequest.setHeader("x-tenant-slug", request.tenantSlug) : (r) => r,
    // After the home tenant's header, so the scope's tenant wins rather than being appended to it.
    HttpClientRequest.setHeaders(orgScopeHeaders(request.scope)),
    HttpClientRequest.setHeaders(headers),
    http.execute,
    Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
    Effect.timeout("15 seconds"),
    Effect.catch((cause) => {
      /**
       * ⚠ THE `response` FIELD EXISTS EVEN WHEN THERE WAS NO RESPONSE. A transport failure — DNS,
       * a refused connection, the student's train going into a tunnel — is a `RequestError`, which
       * declares the field and leaves it undefined, so testing only for its presence and reaching
       * through it threw INSIDE the error constructor. That turned every offline request into a
       * defect, and a defect is not what `loadCatalog` catches: the stale-cache fallback never ran
       * and the sidecar's config load died instead.
       */
      const status = HttpClientError.isHttpClientError(cause) ? cause.response?.status : undefined
      const refusal =
        readRefusal && status === 404 && HttpClientError.isHttpClientError(cause) ? cause.response : undefined
      return (
        refusal
          ? refusal.json.pipe(
              Effect.map(refusalOf),
              Effect.timeout("1 second"),
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.succeed(undefined)
      ).pipe(
        Effect.flatMap((details) =>
          Effect.fail(
            new JolliApiError({
              path,
              ...(status === undefined ? {} : { status }),
              ...(details?.code === undefined ? {} : { code: details.code }),
              message: `Jolli request failed: GET ${path}`,
              cause,
            }),
          ),
        ),
      )
    }),
  )
})

/**
 * A body-carrying request: the share writes and the rename.
 *
 * ⚠ NOT RETRIED, UNLIKE {@link get}. A write that timed out may still have landed, and the student
 * is looking at the panel that will say so on its next read — replaying it blind is how a grant the
 * student just withdrew comes back.
 *
 * ⚠ A NON-2XX ANSWER IS READ FOR ITS `code` BEFORE IT BECOMES AN ERROR. A refusal is an answer the
 * student can act on, and a status alone cannot tell "somebody outside the course" from "the
 * owner themselves".
 */
const send = Effect.fn("Jolli.send")(function* <A, I>(
  request: GatewayRequest,
  method: "POST" | "PATCH" | "DELETE",
  path: string,
  schema: Schema.Codec<A, I>,
  body?: unknown,
  timeout: Duration.Input = "15 seconds",
  headers: Readonly<Record<string, string>> = {},
) {
  const http = yield* HttpClient.HttpClient
  const url = new URL(path, request.origin).toString()
  const failed = (
    cause: unknown,
    status?: number,
    refusal?: { code?: string; explanation?: string; orderWait?: Jolli.TaskOrderWait; retryAfter?: number },
  ) =>
    new JolliApiError({
      path,
      ...(status === undefined ? {} : { status }),
      ...(refusal?.code === undefined ? {} : { code: refusal.code }),
      ...(refusal?.explanation === undefined ? {} : { explanation: refusal.explanation }),
      ...(refusal?.orderWait === undefined ? {} : { orderWait: refusal.orderWait }),
      ...(refusal?.retryAfter === undefined ? {} : { retryAfter: refusal.retryAfter }),
      message: `Jolli request failed: ${method} ${path}`,
      cause,
    })
  let status: number | undefined
  return yield* Effect.gen(function* () {
    const response = yield* HttpClientRequest.make(method)(url).pipe(
      HttpClientRequest.bearerToken(request.token),
      HttpClientRequest.setHeader("User-Agent", yield* App.currentUserAgent),
      request.tenantSlug ? HttpClientRequest.setHeader("x-tenant-slug", request.tenantSlug) : (r) => r,
      // After the home tenant's header, so the scope's tenant wins rather than being appended to it.
      HttpClientRequest.setHeaders(orgScopeHeaders(request.scope)),
      HttpClientRequest.setHeaders(headers),
      body === undefined ? Effect.succeed : HttpClientRequest.bodyJson(body),
      Effect.flatMap((r) => http.execute(r)),
    )
    // Keep the received status even when the body stalls or cannot be decoded.
    status = response.status
    if (response.status >= 200 && response.status < 300) {
      return yield* HttpClientResponse.schemaBodyJson(schema)(response)
    }
    const refusal = yield* response.json.pipe(
      Effect.map(refusalOf),
      Effect.orElseSucceed(() => undefined),
    )
    // Whole seconds only: an HTTP date is not honoured, as the tool activity upload's backoff counts seconds.
    const header = response.status === 429 ? response.headers["retry-after"]?.trim() : undefined
    const retryAfter = header !== undefined && /^\d+$/.test(header) ? Number(header) : undefined
    return yield* Effect.fail(
      failed(undefined, response.status, {
        ...refusal,
        ...(retryAfter === undefined || !Number.isSafeInteger(retryAfter) ? {} : { retryAfter }),
      }),
    )
  }).pipe(
    Effect.timeout(timeout),
    Effect.mapError((cause) => (cause instanceof JolliApiError ? cause : failed(cause, status))),
  )
})

/**
 * Every course the signed-in user can see in every org they belong to, each tagged with its org.
 * NOT only theirs — see `CourseListItem.viewerRole`.
 *
 * ⚠ ASK IT UNSCOPED. The answer names as `home` the org the request ran in, and a scoped read
 * answers as if the scope were home; the catalogue reads `home` to keep home ids bare.
 */
export const fetchMyCourses = (request: GatewayRequest) => get(request, "/api/me/courses", MyCourses)

/** Who is signed in, by user id: what tells a member's own group work from a classmate's. */
export const fetchProfile = (request: GatewayRequest) =>
  get(request, "/api/profile", Schema.Struct({ userId: Schema.Int }))

/** The home org's courses alone, untagged: the list a server without {@link fetchMyCourses}'s `home` still answers. */
export const fetchCourses = (request: GatewayRequest) => get(request, "/api/courses", Schema.Array(CourseListItem))

export const createCourseSkillReference = (
  request: GatewayRequest,
  input: {
    readonly sessionID: string
    readonly skillId: number
    readonly toolCallId: string
    readonly name: string
    readonly turnId?: string
    readonly source?: SkillInvocationSource
  },
) =>
  send(
    request,
    "POST",
    `/api/agent/convos/${encodeURIComponent(input.sessionID)}/skills/${input.skillId}/invocations`,
    CourseSkillReference,
    {
      toolCallId: input.toolCallId,
      name: input.name,
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
      ...(input.source ? { source: input.source } : {}),
    },
  )

export const forkCourseSkills = (
  request: GatewayRequest,
  input: {
    readonly sourceSessionID: string
    readonly sessionID: string
    readonly references: ReadonlyArray<CourseSkillReference>
  },
) =>
  send(
    request,
    "POST",
    `/api/agent/convos/${encodeURIComponent(input.sourceSessionID)}/skills/fork`,
    Schema.Array(ForkedSkillReference),
    { publicSessionId: input.sessionID, references: input.references },
  )

export const fetchCourseSkills = (request: GatewayRequest, sessionID: string) =>
  get(request, `/api/agent/convos/${encodeURIComponent(sessionID)}/skills`, Schema.Array(CourseSkillChoice), true)

/**
 * The MCP servers the tenant wants a Jolli Code session to connect to, keyed by server name. Each
 * entry stays unknown here: the config loader decides what a usable entry looks like.
 */
export const fetchMcpConfig = (request: GatewayRequest) =>
  get(request, "/api/jollicode/mcp-config", Schema.Struct({ mcp: Schema.Record(Schema.String, Schema.Unknown) }))

/**
 * The coding egress rule table the gateway serves for `schema`. With `revision` the gateway serves exactly the snapshot a
 * step named; without it, the table its rollback switch currently selects (the pin). 400 `invalid_schema` and 404
 * `schema_not_served` are refusals like any other.
 */
export const fetchEgressRules = (request: GatewayRequest, schema: number, revision?: string) => {
  const query = new URLSearchParams({ schema: String(schema) })
  if (revision !== undefined) query.set("revision", revision)
  return get(request, `/api/jollicode/egress/rules?${query}`, EgressRules)
}

/** Read the organization's egress mode for a student subtask or a step missing its policy header. */
export const fetchEgressMode = (request: GatewayRequest) =>
  get(
    request,
    "/api/jollicode/egress/mode",
    Schema.Struct({
      mode: Schema.Literals(["off", "shadow", "enforce", "unknown"]),
      childReceipts: Schema.optionalKey(Schema.Literal(1)),
    }),
  )

const sessionQuery = (query: EgressSessionQuery) =>
  new URLSearchParams({ session: query.session, space: String(query.space), agent: String(query.agent) })

/** Read the mode and the data rule device set a session's step would be admitted with (`EgressSessionMode`). */
export const fetchEgressSessionMode = (request: GatewayRequest, query: EgressSessionQuery) =>
  get(request, `/api/jollicode/egress/mode?${sessionQuery(query)}`, EgressSessionMode)

/**
 * Download the data rule device set of `revision` for a session, with the grant its step's response carried. The grant
 * goes in a header, never in the address, so it is not logged with it.
 */
export const fetchEgressDeviceSet = (
  request: GatewayRequest,
  query: EgressSessionQuery & { readonly revision: string; readonly grant: string },
) => {
  const search = sessionQuery(query)
  search.set("revision", query.revision)
  return get(request, `/api/jollicode/egress/org-rules?${search}`, EgressDeviceSet, false, {
    "x-jolli-egress-grant": query.grant,
  })
}

/**
 * One egress report: a refusal Jolli Code made, or a `guard_error` naming a rule revision it could not
 * use. The gateway takes the body as strict JSON and answers 204, with no body.
 */
export const sendEgressReport = (
  request: GatewayRequest,
  body: { readonly kind: string; readonly [field: string]: unknown },
) =>
  // An empty body reads as JSON null, so `Unknown` takes the 204.
  send(request, "POST", "/api/jollicode/egress/reports", Schema.Unknown, body).pipe(Effect.asVoid)

export const sendChildEgressReceipt = (request: GatewayRequest, body: ChildReceipt & { readonly tag: string }) =>
  send(request, "POST", "/api/jollicode/egress/receipts", Schema.Unknown, body, "5 seconds").pipe(Effect.asVoid)

/**
 * Tells the gateway the student stopped one coding attempt, named by the turn and attempt ids its steps sent. The
 * gateway answers 204, with no body, which `Unknown` takes as JSON null.
 */
export const cancelCodingAttempt = (
  request: GatewayRequest,
  sessionID: string,
  attempt: { readonly turnId: string; readonly clientAttemptId: string },
) =>
  send(
    request,
    "POST",
    `/api/agent/convos/${encodeURIComponent(sessionID)}/coding-attempts/cancel`,
    Schema.Unknown,
    attempt,
    "5 seconds",
  ).pipe(Effect.asVoid)

/** The `live` assistants of one course, default first. 404 means "no permission" OR "no course". */
export const fetchAssistantChoices = (request: GatewayRequest, courseId: number) =>
  get(request, `/api/courses/${courseId}/assistant-choices`, Schema.Array(CourseAssistantChoice))

/**
 * The whole chat-model catalogue, flattened to `UUID -> model + its protocol`.
 *
 * ⚠ EACH MODEL CARRIES ITS PROVIDER'S PROTOCOL AND NAME. Downstream code (the provider
 * config generator, the assistant mapper) uses the protocol to decide which `@ai-sdk/*`
 * package to route the call through and which HTTP path to hit, and the name to label the
 * picker group, so a vendor the gateway adds is shown by its own name without a client release.
 *
 * ⚠ A DISABLED PROVIDER TAKES ITS WHOLE GROUP WITH IT, which is the field's documented meaning.
 */
export const fetchModelIndex = (request: GatewayRequest) =>
  get(request, "/api/agent/models", Schema.Array(AgentModelProvider)).pipe(
    Effect.map((providers) => {
      const index = new Map<string, CatalogModel>()
      for (const provider of providers) {
        if (!provider.isActive) continue
        for (const model of provider.models) {
          if (model.isActive) index.set(model.id, { ...model, protocol: provider.protocol, vendor: provider.name })
        }
      }
      return index
    }),
  )

/**
 * Who may read one of the caller's conversations, by the public ID this client declared for it.
 *
 * ⚠ 404 MEANS "NOT YOURS OR NOT THERE", DELIBERATELY INDISTINGUISHABLE — jolliedu answers both the
 * same so ids cannot be enumerated. For a session this client owns it almost always means the first
 * message has not reached the gateway yet.
 */
export const fetchConversationVisibility = (request: GatewayRequest, sessionID: string) =>
  get(request, `/api/agent/convos/${encodeURIComponent(sessionID)}`, ConversationDetail).pipe(
    Effect.map((detail) => detail.visibility),
  )

/**
 * The same visibility, from the owner's read that carries nothing else — cheap enough to ask for
 * every session a header shows.
 *
 * ⚠ ITS 404 IS THE DETAIL'S: "not yours or not there", which for a session this client owns means
 * unsynced. Never retried against the detail — that would put the unpaged timeline back behind
 * every header this read was made cheap for.
 */
export const fetchConversationShares = (request: GatewayRequest, sessionID: string) =>
  get(request, `/api/agent/convos/${encodeURIComponent(sessionID)}/shares`, ConversationVisibility)

/**
 * Name one of the caller's conversations, so the web lists it by the title this client shows.
 *
 * ⚠ THE GATEWAY NEVER LEARNS A TITLE ANY OTHER WAY. It creates a coding-agent conversation from the
 * first model call's headers, with no title and auto-titling off, so without this the web shows it
 * as untitled forever. The answer is the whole conversation detail, timeline included; nothing in it
 * is read.
 */
export const renameConversation = (request: GatewayRequest, sessionID: string, title: string) =>
  send(request, "PATCH", `/api/agent/convos/${encodeURIComponent(sessionID)}`, Schema.Unknown, { title }).pipe(
    Effect.asVoid,
  )

/** Everybody seated in one course, staff and students both. */
export const fetchCourseMembers = (request: GatewayRequest, courseId: number) =>
  get(request, `/api/spaces/${courseId}/members`, Schema.Array(SpaceMember))

/**
 * Name a reader — one person by user id, or `everyone` for the course's class.
 *
 * ⚠ THE FIELD IS `subjectUserId` EVEN FOR THE CLASS, which is jolliedu keeping deployed clients
 * working rather than a mistake here. A refusal fails with `status: 400` and the reason in `code`.
 */
export const shareConversation = (
  request: GatewayRequest,
  sessionID: string,
  subject: number | "everyone",
  access: string,
) =>
  send(request, "POST", `/api/agent/convos/${encodeURIComponent(sessionID)}/shares`, ConversationVisibility, {
    subjectUserId: subject,
    access,
  })

/** Take one grant back. Removing a grant that was not there is not an error. */
export const unshareConversation = (request: GatewayRequest, sessionID: string, subject: number | "everyone") =>
  send(
    request,
    "DELETE",
    `/api/agent/convos/${encodeURIComponent(sessionID)}/shares/${subject}`,
    ConversationVisibility,
  )

/**
 * CREATE THE CONVERSATION ON THE GATEWAY BEFORE THE STUDENT HAS SAID ANYTHING, UNDER THE ID THIS
 * CLIENT WILL USE LOCALLY, AND ANSWER WITH THE AGENT'S OPENER WHEN IT HAS ONE.
 *
 * ⚠ 45 SECONDS, NOT `send`'S 15. A dynamic opener is a model call the server budgets twenty seconds
 * for, made before it answers; the shorter wait would give up on every one that is merely slow.
 *
 * ⚠ RETRIED ONCE, WITH THE SAME ID, ONLY WHEN NO RESPONSE CAME BACK AT ALL. The call is idempotent
 * by id — a second request returns the row the first one made, opener included, without writing a
 * new one — so a dropped connection is safe to replay. A timeout is not retried: the first request
 * may still be generating, and stacking a second 45 seconds behind it is a wait no student sits
 * through. An HTTP status is an answer and is never retried.
 *
 * ⚠ A FAILURE IS NEVER "NO OPENER". The server may have stored one the student did not see, and
 * entering the chat as though it had not would leave the model answering a greeting nobody read.
 * Refusals carry the gateway's `code` (`assistant_not_open`, `assistant_closed`,
 * `session_binding_conflict`, `session_not_found`); a 404 with no code is a course or assistant
 * that is gone.
 *
 * ⚠ THE ID IS SAFE TO CHOOSE CLIENT-SIDE because a session id carries far more entropy than anyone
 * could guess, which is what makes "this id is taken" — visible as 404 versus 201 — tell nobody
 * anything.
 */
export const openConversation = (
  request: GatewayRequest,
  input: { spaceId: number; courseAssistantId: number; publicSessionId: string },
) =>
  send(
    request,
    "POST",
    "/api/agent/convos",
    OpenedConversation,
    {
      spaceId: input.spaceId,
      courseAssistantId: input.courseAssistantId,
      origin: "coding_agent",
      publicSessionId: input.publicSessionId,
    },
    "45 seconds",
  ).pipe(
    Effect.retry({ times: 1, while: (error) => error.status === undefined && isTransportFailure(error.cause) }),
    Effect.map((detail) => ({ opener: detail.config?.opener?.text })),
  )

/** No response at all — not a timeout, not a body we could not read. */
function isTransportFailure(cause: unknown) {
  return HttpClientError.isHttpClientError(cause) && cause.reason._tag === "TransportError"
}

// ── A student's assignments ─────────────────────────────────────────────────────────────────────

const assignmentsOf = (courseId: number) => `/api/courses/${courseId}/assignments`

const partOf = (courseId: number, assignmentId: number, partId: number) =>
  `${assignmentsOf(courseId)}/${assignmentId}/parts/${partId}`

/**
 * One course's assignments, as its student's Assignments tab groups them.
 *
 * ⚠ A STUDENT'S READ ONLY. Staff are answered the same path with an empty student's view, which is
 * nothing this client could work in; the course list leaves staff's courses out before this is asked.
 */
export const fetchStudentAssignments = (request: GatewayRequest, courseId: number) =>
  get(request, `${assignmentsOf(courseId)}/student-view`, StudentAssignmentList)

/** One assignment with the student's own work. 404 is a draft, or not theirs; one not open is refused. */
export const fetchStudentAssignment = (request: GatewayRequest, courseId: number, assignmentId: number) =>
  get(request, `${assignmentsOf(courseId)}/${assignmentId}/student-view`, StudentAssignment)

/**
 * START A TASK'S SESSION ON THE GATEWAY, UNDER THE ID THIS CLIENT WILL USE LOCALLY.
 *
 * ⚠ {@link openConversation}'S RULES, FOR ITS REASONS. 45 seconds, because the opener is a model call
 * made before the answer; retried once under the same id when no response came back at all, because
 * the route is idempotent by id. A refusal carries the gateway's `code` and its `explanation`. The
 * answer's `binding` is the course and agent to record the session under.
 */
export const startTaskSession = (
  request: GatewayRequest,
  input: { courseId: number; assignmentId: number; partId: number; publicSessionId: string },
) =>
  send(
    request,
    "POST",
    `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/sessions`,
    StartedTaskSession,
    { publicSessionId: input.publicSessionId },
    "45 seconds",
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  ).pipe(
    Effect.retry({ times: 1, while: (error) => error.status === undefined && isTransportFailure(error.cause) }),
    Effect.map((detail) => ({
      opener: detail.config?.opener?.text,
      binding: { courseId: String(detail.courseId), assistantId: String(detail.courseAssistantId) },
      ...(detail.groupId === undefined ? {} : { groupId: detail.groupId }),
    })),
  )

const handInBody = (input: HandInInput) => ({
  publicSessionId: input.publicSessionId,
  ...(input.reflection === undefined ? {} : { reflection: input.reflection }),
  ...(input.project === undefined ? {} : { project: input.project }),
})

/**
 * WHAT HANDING THE SESSION IN WOULD HAND IN, CHECKED AS THE HAND-IN WILL BE.
 *
 * ⚠ 90 SECONDS. The gateway writes the summary before it answers, a model call over the whole
 * session; `send`'s 15 would give up on every long one. Not retried: a second request would write
 * the summary twice.
 */
export const previewHandIn = (request: GatewayRequest, input: HandInInput) =>
  send(
    request,
    "POST",
    `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/preview`,
    HandInPreview,
    handInBody(input),
    "90 seconds",
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  )

/**
 * HAND THE SESSION IN, UP TO WHERE ITS PREVIEW ENDED IT.
 *
 * ⚠ NOT RETRIED. A hand-in that timed out may have landed, and a second one is refused as already
 * handed in — a refusal the student would read as their work being lost.
 */
export const handIn = (request: GatewayRequest, input: HandInInput, approved: HandInPreview) => {
  const path = `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/hand-in`
  if (!approved.previewToken)
    return Effect.fail(
      new JolliApiError({
        path,
        message: "This course service cannot lock what the preview covers. Hand in on the web instead.",
      }),
    )
  return send(
    request,
    "POST",
    path,
    HandInResult,
    { ...handInBody(input), throughSeq: approved.throughSeq, previewToken: approved.previewToken },
    "30 seconds",
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  )
}

const chatBody = (input: HandInChatInput) => ({
  publicSessionId: input.publicSessionId,
  ...(input.project === undefined ? {} : { project: input.project }),
})

/**
 * WHAT HANDING IN THIS CHAT WOULD LET THE TEACHER READ, AT A TASK THAT TAKES SEVERAL CHATS.
 *
 * ⚠ NO SUMMARY IS WRITTEN, so `send`'s own timeout stands: summaries are made after the task is submitted.
 */
export const previewHandInChat = (request: GatewayRequest, input: HandInChatInput) =>
  send(
    request,
    "POST",
    `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/chats/preview`,
    HandInChatPreview,
    chatBody(input),
    undefined,
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  )

/**
 * HAND THE CHAT IN, UP TO WHERE ITS PREVIEW ENDED IT. THE TASK IS NOT SUBMITTED BY IT.
 *
 * ⚠ NOT RETRIED HERE. Sent again at the same cut the gateway answers it as the first; the tool reads the task
 * instead, which says what stands.
 */
export const handInChat = (request: GatewayRequest, input: HandInChatInput, approved: HandInChatPreview) =>
  send(
    request,
    "POST",
    `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/chats`,
    HandInResult,
    { ...chatBody(input), throughSeq: approved.throughSeq, previewToken: approved.previewToken },
    "30 seconds",
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  )

const submitBody = (input: SubmitChatsInput) => ({
  publicSessionId: input.publicSessionId,
  ...(input.reflection === undefined ? {} : { reflection: input.reflection }),
  ...(input.project === undefined ? {} : { project: input.project }),
})

/**
 * What submitting a task that takes several chats would hand in: every chat as it was last handed in, or as it stands
 * now at a task that takes every chat.
 */
export const previewSubmitChats = (request: GatewayRequest, input: SubmitChatsInput) =>
  send(
    request,
    "POST",
    `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/submit/preview`,
    SubmitChatsPreview,
    submitBody(input),
    undefined,
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  )

/**
 * SUBMIT THE TASK WITH THE CHATS ITS PREVIEW LISTED.
 *
 * ⚠ NOT RETRIED, as a hand-in is not: one that timed out may have landed, and the gateway answers a second as the
 * first only while it can still recognise it.
 */
export const submitChats = (request: GatewayRequest, input: SubmitChatsInput, approved: SubmitChatsPreview) =>
  send(
    request,
    "POST",
    `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/submit`,
    HandInResult,
    { ...submitBody(input), previewToken: approved.previewToken },
    "30 seconds",
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  )

/**
 * Turn the whole assignment in. The answer is the assignment as it now stands.
 *
 * `handIn` names the tasks it submits with it — each that takes several chats, with every chat handed in and where it
 * was handed in, or every chat and where it ends at one that takes them all. Sent only when there is one, so an
 * assignment without any is turned in as it always was; with one it writes what a submit of each would, and has as long
 * to answer.
 *
 * `turnsIn` is what the student was told, where a group's work waits for every member to say it's ready: that this turns
 * it in, or that others still have to say so. The gateway refuses it when it is the other by then.
 */
export const turnInAssignment = (
  request: GatewayRequest,
  input: {
    courseId: number
    assignmentId: number
    expectedGroup?: { id: number; memberIds: readonly number[]; turnsIn?: boolean }
    handIn?: ReadonlyArray<{
      partId: number
      chats: ReadonlyArray<{ attemptId: number; throughSeq: number }>
    }>
  },
) => {
  const submits = input.handIn !== undefined && input.handIn.length > 0
  const body = {
    ...(input.expectedGroup ? { expectedGroup: input.expectedGroup } : {}),
    ...(submits ? { handIn: input.handIn } : {}),
  }
  return send(
    request,
    "POST",
    `${assignmentsOf(input.courseId)}/${input.assignmentId}/turn-in`,
    StudentAssignment,
    Object.keys(body).length > 0 ? body : undefined,
    submits ? "30 seconds" : undefined,
  )
}

/** Whether the school collects tool activity, and the `since` that dates it; `since` is null while off. */
export const ToolEventSettings = Schema.Struct({ enabled: Schema.Boolean, since: Schema.NullOr(Schema.String) })

/**
 * ⚠ A 404 IS A FAILED READ, NOT "OFF". The route answers every signed-in read, off included, with its settings; a 404
 * is something in front of it (a proxy, an ingress, a server without the route), and taking it as off would throw the
 * queue away. Only an upload's own 404 `not_enabled` turns reporting off.
 */
export const fetchToolEventSettings = (request: GatewayRequest) =>
  get(request, "/api/jollicode/tool-events/settings", ToolEventSettings)

/** What the gateway made of one batch: counts, per-reason rejections, and the current `since`. */
export const ToolEventsAnswer = Schema.Struct({
  accepted: Schema.Number,
  duplicates: Schema.Number,
  rejected: Schema.Record(Schema.String, Schema.Number),
  since: Schema.NullOr(Schema.String),
})

/** Where tool events are sent. */
export const TOOL_EVENTS_PATH = "/api/jollicode/tool-events"

/**
 * This device's clock as it sends a batch, so the gateway can measure how far it is off and move the batch's times onto
 * its own clock. A header rather than a body key, as the gateway reads the body strictly.
 */
export const TOOL_EVENTS_SENT_AT_HEADER = "x-jolli-sent-at"

/**
 * Sends one batch; `sentAt` is this device's clock, in epoch milliseconds, as it sends it. A time that is no date sends
 * no header, as an older client does: the gateway then stores the batch's times as they are. `timeout` bounds the
 * whole exchange, the answer's body included.
 */
export const sendToolEvents = (
  request: GatewayRequest,
  body: { readonly events: ReadonlyArray<JolliToolActivityEvent.ToolEvent>; readonly dropped: number },
  sentAt: number,
  timeout: Duration.Input,
) =>
  // Built inside the effect, so nothing about the time can throw before the caller's handlers are in place.
  Effect.suspend(() => {
    const date = new Date(sentAt)
    return send(
      request,
      "POST",
      TOOL_EVENTS_PATH,
      ToolEventsAnswer,
      body,
      timeout,
      Number.isFinite(date.getTime()) ? { [TOOL_EVENTS_SENT_AT_HEADER]: date.toISOString() } : {},
    )
  })
