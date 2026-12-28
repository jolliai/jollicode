/**
 * WHAT JOLLI EDU ACTUALLY RETURNS, DECODED — AND NOTHING ELSE.
 *
 * ⚠ THIS LAYER HUGS THE WIRE, ON PURPOSE. The shapes below are Jolli Edu's, field for field,
 * numeric ids included; the domain types this repo renders live in `@opencode-ai/schema/jolli` and
 * the mapping between them belongs to the caller. Keeping the two apart is what makes "the gateway
 * changed a field" a diff in one file rather than a hunt through the renderer.
 *
 * ⚠ AND IT HOLDS NO CREDENTIAL. Three surfaces need these calls and each gets its token from
 * somewhere different — the desktop from the OS keychain, the sidecar from its environment, the
 * bare CLI from `auth.json`. A module that reached for one would work on exactly one of them.
 *
 * Contract verified against jolliedu's `origin/main`:
 *   GET /api/me/courses                       MeRouter.ts            requireAuth(), fanned out across the person's orgs
 *   GET /api/courses                          CourseRouter.ts:1289   requireAuth(), home org only — for a server that predates the one above
 *   GET /api/courses/:id/assistant-choices    CourseRouter.ts:1993   spaces.view, 404-on-no-permission
 *   GET /api/agent/models                     AgentModelRouter.ts:21 any signed-in user
 * The cross-org list answers `{ courses, unavailable, home }`; the rest a bare array.
 *
 * And the local coding-session share surface, verified against the same tree. Group chat shares
 * have their own participant rules in `group-chat-resources.ts`:
 *   POST   /api/agent/convos                        AgentConvoRouter.ts   `coding_agent` origin, see openConversation
 *   GET    /api/agent/convos/:id                    AgentConvoRouter.ts   owner only, 404 otherwise
 *   PATCH  /api/agent/convos/:id                    AgentConvoRouter.ts   owner only, 404 otherwise
 *   GET    /api/agent/convos/:id/shares             ConversationShareRouter.ts   owner only, 404 otherwise
 *   POST   /api/agent/convos/:id/shares             ConversationShareRouter.ts   owner only
 *   DELETE /api/agent/convos/:id/shares/:subject    ConversationShareRouter.ts   owner only
 *   GET    /api/spaces/:id/members                  SpaceMemberRouter.ts  spaces.view
 * The shares read and the share writes answer with the conversation's composed visibility, the convo
 * read carries the same object under `visibility`, and the roster is a bare array.
 *
 * And a student's assignments, all mounted on `/api/courses/:id/assignments` (AssignmentRouter.ts):
 *   GET  /student-view                                       the student's list, in three groups
 *   GET  /:assignmentId/student-view                         one assignment with the student's own work
 *   POST /:assignmentId/parts/:partId/jolli-code/sessions    start a task's session, idempotent by id
 *   POST /:assignmentId/parts/:partId/jolli-code/preview     what handing the session in would hand in
 *   POST /:assignmentId/parts/:partId/jolli-code/hand-in     hand it in, up to where the preview ended it
 *   POST /:assignmentId/parts/:partId/jolli-code/chats/preview   at a task that takes several chats: what handing in
 *                                                                this chat would let the teacher read
 *   POST /:assignmentId/parts/:partId/jolli-code/chats           hand the chat in; the task is not submitted by it
 *   POST /:assignmentId/parts/:partId/jolli-code/submit/preview  what submitting such a task would hand in
 *   POST /:assignmentId/parts/:partId/jolli-code/submit          submit it, with the chats its preview listed
 *   POST /:assignmentId/turn-in                              turn the whole assignment in
 * A refusal answers `{ code, error }`, `error` being the sentence the student is to read.
 */
import { Duration, Effect, Schedule, Schema } from "effect"
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { Brand } from "../brand"
import { orgScopeHeaders, type OrgScope } from "./org-scoped-id"
import { isJolliOriginAllowed, parseJolliUrl } from "./origin"
import { Jolli } from "@opencode-ai/schema/jolli"
import { JOLLI_CODE_PARTICIPATION_HEADER, JOLLI_CODE_PARTICIPATION_VERSION } from "./coding-headers"
import type { ToolEvent } from "./tool-activity-event"

export class JolliApiError extends Schema.TaggedErrorClass<JolliApiError>()("Jolli.ApiError", {
  path: Schema.String,
  /** Absent when the request never got a response. */
  status: Schema.optional(Schema.Number),
  /**
   * The machine-readable reason a write was refused, when the gateway sent one. Read by the share
   * writes ({@link shareConversation}) and by {@link openConversation}.
   */
  code: Schema.optional(Schema.String),
  /**
   * The gateway's own sentence for the student, when a refusal sent one: the assignment routes word
   * every refusal with its next step, and saying it again here would be a second wording to keep in
   * step with theirs.
   */
  explanation: Schema.optional(Schema.String),
  orderWait: Schema.optional(Jolli.TaskOrderWait),
  /** Seconds the gateway asked the client to wait, from `Retry-After` on a 429. */
  retryAfter: Schema.optional(Schema.Number),
  /**
   * Set when the answer came from the gateway itself: a refusal whose body is its own JSON error
   * (`{ error, code? }`). A page that a proxy, CDN or ingress answered in its place leaves it unset, and
   * its status says nothing the gateway decided. Only group chat reads record it.
   */
  fromGateway: Schema.optional(Schema.Boolean),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * WHAT A FAILED GATEWAY CALL MEANS: `refused`, a 4xx other than 401, where the gateway said no and
 * wrote nothing; `expired`, a 401, a credential to renew, where nothing was written either; `failed`,
 * anything else — no answer, a 5xx, or a 2xx whose body would not decode — after which a write may
 * have landed.
 *
 * ⚠ A 2XX THAT WOULD NOT DECODE IS `failed`, NOT `refused`. The gateway did what was asked; telling
 * the student it refused would have them try again at something already done.
 */
export function failureOf(error: JolliApiError) {
  if (error.status === 401) return "expired" as const
  if (error.status !== undefined && error.status >= 400 && error.status < 500) return "refused" as const
  return "failed" as const
}

/**
 * WHERE TO CALL AND AS WHOM.
 *
 * ⚠ `origin` IS AN ORIGIN, NEVER A TENANT URL WITH A PATH. Jolli mounts its API at the origin root
 * even when the tenant is addressed path-wise (`https://host/acme`), in which case the slug travels
 * as a header instead — concatenating an API path onto the tenant URL reaches the app router, not
 * the API. Build one with {@link gatewayRequest}, which makes that split for you.
 */
export interface GatewayRequest {
  readonly origin: string
  readonly tenantSlug?: string
  readonly token: string
  /**
   * WHO THIS REQUEST IS FOR, AS SOMETHING THAT OUTLIVES THE TOKEN.
   *
   * ⚠ IT EXISTS BECAUSE THE ACCESS TOKEN ROTATES AND THE CACHE FILENAME MUST NOT. `cache.ts` keys a
   * student's snapshot on this so two people on one machine never read each other's; keying it on
   * the token itself orphaned the file on every refresh and dropped the student into a cold
   * three-request reload on the startup path. Minted once per sign-in and stored on the credential
   * row — never re-minted by a refresh.
   *
   * ⚠ IT IS NOT A SECRET AND MUST NOT BE USED AS ONE. Only `token` authenticates anything.
   */
  readonly identity: string
  /**
   * WHICH ORG THIS REQUEST RUNS IN, when it is not the home one. Its tenant and org replace the
   * base URL's tenant header on the wire. It is per-request, so the catalogue cache key does not read it.
   */
  readonly scope?: OrgScope
}

/** The same request, aimed at `org`; with no org it is returned untouched. */
export function scopedRequest(request: GatewayRequest, org: OrgScope | undefined): GatewayRequest {
  return org ? { ...request, scope: org } : request
}

/** What a caller must hold to address the gateway: something to send, and something to file it under. */
export interface GatewayCredential {
  readonly token: string
  readonly identity: string
}

/**
 * Split a tenant base URL (`https://acme.jolli.ai` or `https://host/acme`) into the origin every
 * route is mounted on and the slug a path-based deployment carries in a header.
 *
 * ⚠ IT RE-CHECKS THE ALLOWLIST rather than trusting whoever stored the URL. A long-lived process
 * can be holding a value that was allowlisted when it was read and is not any more, and this
 * request carries the student's credential — same reason `exchange.ts` re-checks.
 */
export function gatewayRequest(baseUrl: string, credential: GatewayCredential): GatewayRequest | undefined {
  if (!URL.canParse(baseUrl)) return undefined
  if (!isJolliOriginAllowed(baseUrl)) return undefined
  const tenant = parseJolliUrl(baseUrl)
  return {
    origin: tenant.origin,
    ...(tenant.tenantSlug ? { tenantSlug: tenant.tenantSlug } : {}),
    token: credential.token,
    identity: credential.identity,
  }
}

// ── The wire shapes ─────────────────────────────────────────────────────────────────────────────

/** jolliedu `common/src/types/Course.ts:126`. */
export const CourseListItem = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  code: Schema.String,
  /**
   * ⚠ DECODED AS A STRING, NARROWED LATER. A closed union here would fail the WHOLE array on one
   * unrecognised value, and `schemaBodyJson` has no per-element recovery — so the day Jolli Edu
   * adds a course status, every student is locked out of the app and told their network is down.
   * The mapping layer decides what an unknown status means; the wire decoder's job is to let the
   * response through.
   */
  status: Schema.String,
  /** Whether this course's work happens in Jolli Code. The professor sets it. */
  requiresCoding: Schema.Boolean,
  endsOn: Schema.NullOr(Schema.String),
  /**
   * The viewer's role in THIS course, and the only way to tell a course of theirs from one an
   * institution administrator merely has sight of — see the filter in `packages/opencode`.
   */
  /** Open for the same reason as {@link status}: a new role must not lock anybody out. */
  viewerRole: Schema.NullOr(Schema.String),
  isStaff: Schema.Boolean,
}).annotate({ identifier: "JolliApi.CourseListItem" })
export interface CourseListItem extends Schema.Schema.Type<typeof CourseListItem> {}

/**
 * jolliedu `common/src/types/OrgScope.ts` `OrgRef`, less the ids this client does not read.
 *
 * ⚠ ONLY THE SLUGS ARE REQUIRED. Every course and every `unavailable` entry decodes one, so a field
 * the client merely displays being null on one org would fail the whole list — every org's courses
 * down over one org's label. The slugs are the address; without them a course cannot be asked about.
 */
export const OrgRef = Schema.Struct({
  tenantSlug: Schema.String,
  orgSlug: Schema.String,
  institutionName: Schema.optional(Schema.NullOr(Schema.String)),
  orgName: Schema.optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "JolliApi.OrgRef" })
export interface OrgRef extends Schema.Schema.Type<typeof OrgRef> {}

/** jolliedu `common/src/types/MyCourses.ts` `MyCourseListItem`: a course and the org it lives in. */
export const MyCourseListItem = Schema.Struct({ ...CourseListItem.fields, org: OrgRef }).annotate({
  identifier: "JolliApi.MyCourseListItem",
})
export interface MyCourseListItem extends Schema.Schema.Type<typeof MyCourseListItem> {}

/**
 * jolliedu `common/src/types/MyCourses.ts` `MyCoursesResponse`, less what this client does not read.
 *
 * ⚠ `home` IS OPTIONAL ON THE WIRE TYPE for a server that predates it. Without it the client cannot
 * tell which org is home, so the catalogue does not read such an answer — see `listCourses` in `cache.ts`.
 */
export const MyCourses = Schema.Struct({
  courses: Schema.Array(MyCourseListItem),
  /**
   * Orgs that did not answer in time; their courses are missing from `courses`. Optional only so a
   * server that leaves it out reads as "every org answered" rather than failing the whole list.
   */
  unavailable: Schema.optional(Schema.Array(OrgRef)),
  home: Schema.optional(OrgRef),
}).annotate({ identifier: "JolliApi.MyCourses" })
export interface MyCourses extends Schema.Schema.Type<typeof MyCourses> {}

/** Course skill catalog metadata, without instruction bodies. */
export const CourseSkillChoice = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  command: Schema.String,
  description: Schema.String,
})
export type CourseSkillChoice = typeof CourseSkillChoice.Type

export const CourseSkillReference = Jolli.CourseSkillReference
export type CourseSkillReference = typeof CourseSkillReference.Type

/**
 * Student-facing assistant choices. Only live assistants are returned, with the default first.
 * Teacher and skill instructions never reach this client.
 */
export const CourseAssistantChoice = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  blurb: Schema.String,
  /** A closed set of 16 names the client maps to a glyph; kept loose here, narrowed on mapping. */
  icon: Schema.String,
  accent: Schema.Number,
  worksThroughProblems: Schema.Boolean,
  answersFromMaterialsOnly: Schema.Boolean,
  showCitations: Schema.Boolean,
  includeAssignments: Schema.optional(Schema.Boolean),
  /** A Registry UUID. Never null: only a `live` assistant is offered and `live` requires a model. */
  modelId: Schema.String,
  /** Registry UUIDs. Empty means UNRESTRICTED, not "no models". */
  allowedModelIds: Schema.Array(Schema.String),
  /**
   * What the teacher wrote for students to read before they start. Empty means none.
   *
   * ⚠ IT AND THE FOUR FIELDS AFTER IT ARE OPTIONAL BECAUSE A SERVER THAT PREDATES THEM MUST STILL
   * DECODE. `schemaBodyJson` fails the whole array on one missing key, so requiring them would lock
   * every student of an older tenant out over a feature they cannot use anyway. `toAssistant` fills
   * the defaults: no brief, no window, chat allowed, the agent does not speak first.
   */
  /** Null is the same as absent: a teacher who wrote no brief may be stored either way. */
  brief: Schema.optional(Schema.NullOr(Schema.String)),
  /** ISO instants bounding when a new chat may start; null on a side means unbounded. */
  startsAt: Schema.optional(Schema.NullOr(Schema.String)),
  endsAt: Schema.optional(Schema.NullOr(Schema.String)),
  directChatEnabled: Schema.optional(Schema.Boolean),
  /** Whether the agent speaks first. Only newer servers send it. */
  opensConversation: Schema.optional(Schema.Boolean),
  skills: Schema.optional(Schema.Array(CourseSkillChoice)),
}).annotate({ identifier: "JolliApi.CourseAssistantChoice" })
export interface CourseAssistantChoice extends Schema.Schema.Type<typeof CourseAssistantChoice> {}

/** jolliedu `common/src/types/AgentHub.ts:44`. */
export const AgentModel = Schema.Struct({
  /** The Registry UUID that `allowedModelIds` names. */
  id: Schema.String,
  /** The public model name the LLM router accepts, e.g. `claude-sonnet-4-5`. */
  name: Schema.String,
  /** Open for the same reason as the course fields; an unknown tier simply produces no nudge. */
  category: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  isActive: Schema.Boolean,
  /**
   * What the model accepts as input (`text`, `image`, `pdf`, ...), as the catalogue answers for it.
   *
   * ⚠ OPTIONAL, AND ABSENT MEANS UNKNOWN. A backend that predates the field, and a model its
   * catalogue has no answer for, both omit it; the provider config then declares nothing and the
   * model keeps the defaults it had before. Open strings for the reason `category` is open: a
   * modality this client has not heard of must not fail the whole array.
   */
  inputModalities: Schema.optional(Schema.Array(Schema.String)),
}).annotate({ identifier: "JolliApi.AgentModel" })
export interface AgentModel extends Schema.Schema.Type<typeof AgentModel> {}

const AgentModelProvider = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /**
   * The wire protocol this provider's models are reached over. Held as an open
   * string for the same reason `CourseListItem.status` is: a value the client
   * has not heard of must not fail the whole array. The mapping layer leaves a
   * model on such a protocol out (`runnableModels` in `catalog.ts`), since this
   * build has no provider to send it through.
   */
  protocol: Schema.String,
  isActive: Schema.Boolean,
  models: Schema.Array(AgentModel),
}).annotate({ identifier: "JolliApi.AgentModelProvider" })

/**
 * jolliedu `common/src/types/CourseChat.ts` — `ConversationPersonShare` | `ConversationClassShare`.
 *
 * ⚠ `access` IS AN OPEN STRING HERE for the reason `CourseListItem.status` is: a level this client
 * has not heard of must not fail the whole visibility object. The mapping narrows it.
 */
const ConversationShareRow = Schema.Union([
  Schema.Struct({
    subjectIsClass: Schema.Literal(false),
    subjectUserId: Schema.Number,
    name: Schema.String,
    detail: Schema.optional(Schema.NullOr(Schema.String)),
    access: Schema.String,
  }),
  Schema.Struct({
    subjectIsClass: Schema.Literal(true),
    classSize: Schema.Number,
    access: Schema.String,
  }),
])

/**
 * jolliedu `common/src/types/CourseChat.ts` — `ConversationVisibility`.
 *
 * ⚠ ON THIS CODING-SESSION PATH, `shares` IS ABSENT FOR ANYBODY BUT THE OWNER. These helpers ask as the owner, so
 * absence here means the gateway withheld the list, and the mapping reads it as "nobody" rather
 * than guessing.
 */
export const ConversationVisibility = Schema.Struct({
  courseCode: Schema.NullOr(Schema.String),
  courseId: Schema.NullOr(Schema.Number),
  mayControl: Schema.Boolean,
  shares: Schema.optional(Schema.Array(ConversationShareRow)),
}).annotate({ identifier: "JolliApi.ConversationVisibility" })
export interface ConversationVisibility extends Schema.Schema.Type<typeof ConversationVisibility> {}

/**
 * The one field of jolliedu's `AgentSessionDetail` this client reads.
 *
 * ⚠ THE WHOLE DETAIL COMES DOWN THE WIRE — timeline included, unpaged. Only `visibility` is decoded,
 * and the renderer asks for it only when the share panel opens or the coaching gate's cached answer
 * is stale. What is asked per session on screen goes to {@link fetchConversationShares} instead.
 */
const ConversationDetail = Schema.Struct({ visibility: ConversationVisibility })

/**
 * The one field of the detail `POST /api/agent/convos` answers with that this client reads: the
 * opener, with the student's and teacher's names already put in.
 *
 * ⚠ EVERY LEVEL IS OPTIONAL, AND AN ABSENT OPENER IS A SUCCESS. The server still creates the
 * conversation without one when the school has AI switched off, the generator is saturated, or it
 * failed — and the student then simply starts typing, as on the web.
 */
const OpenedConversation = Schema.Struct({
  config: Schema.optional(
    Schema.NullOr(Schema.Struct({ opener: Schema.optional(Schema.NullOr(Schema.Struct({ text: Schema.String }))) })),
  ),
})

/**
 * A task's session as the gateway started it: the opener, and the course and agent the TASK bound it to.
 *
 * ⚠ THE AGENT IS THE GATEWAY'S ANSWER, NOT THE ONE ASKED FOR. The task decides it, and every turn the
 * session takes is checked against it; a session recorded under any other would be refused as a
 * binding conflict on its first message.
 */
const StartedTaskSession = Schema.Struct({
  ...OpenedConversation.fields,
  courseId: Schema.Number,
  courseAssistantId: Schema.Number,
})

/** jolliedu `common/src/types/SpaceMember.ts` — `SpaceMemberWithUser`, trimmed to what a picker reads. */
export const SpaceMember = Schema.Struct({
  userId: Schema.Number,
  /** Open for the same reason as `CourseListItem.viewerRole`: a new role must not fail the roster. */
  role: Schema.String,
  userName: Schema.NullOr(Schema.String),
  userEmail: Schema.String,
}).annotate({ identifier: "JolliApi.SpaceMember" })
export interface SpaceMember extends Schema.Schema.Type<typeof SpaceMember> {}

/**
 * What a part asks the student to hand in. jolliedu `common/src/types/Assignment.ts` —
 * `AssignmentPartTurnIn`.
 */
export const AssignmentTurnIn = Schema.Struct({
  transcript: Schema.Boolean,
  summary: Schema.Boolean,
  reflection: Schema.Boolean,
}).annotate({ identifier: "JolliApi.AssignmentTurnIn" })
export interface AssignmentTurnIn extends Schema.Schema.Type<typeof AssignmentTurnIn> {}

/**
 * jolliedu `AssignmentProgress`, trimmed to what this client reads.
 *
 * ⚠ `state` IS AN OPEN STRING for the reason `CourseListItem.status` is: a state this client has not
 * heard of must not fail the whole list.
 */
const AssignmentProgress = Schema.Struct({
  state: Schema.String,
  /** The required parts: an optional one is counted apart, below. */
  partsSubmitted: Schema.Number,
  partsTotal: Schema.Number,
  /**
   * The optional parts owed, handed in or not, and how many of them are handed in. Absent when there are
   * none, and from a server that predates them.
   */
  optionalSubmitted: Schema.optional(Schema.Number),
  optionalTotal: Schema.optional(Schema.Number),
  turnedInAt: Schema.NullOr(Schema.String),
})

/**
 * One part a student owes, as their list names it. jolliedu `StudentAssignmentTask`.
 *
 * ⚠ `workedIn` IS OPEN, AND READ AS A WEB TASK WHEN IT IS NOT `jolli_code`: a place this client does
 * not know is not one it can work in.
 */
export const StudentAssignmentTask = Schema.Struct({
  partId: Schema.Number,
  assistantId: Schema.Number,
  workedIn: Schema.String,
  submitted: Schema.Boolean,
}).annotate({ identifier: "JolliApi.StudentAssignmentTask" })
export interface StudentAssignmentTask extends Schema.Schema.Type<typeof StudentAssignmentTask> {}

/**
 * One row of a student's Assignments tab. jolliedu `StudentAssignmentListItem`.
 *
 * ⚠ `tasks` IS OPTIONAL BECAUSE A SERVER THAT PREDATES JOLLI CODE TASKS DOES NOT SEND IT, and such a
 * server has no task to work here: absent reads as none.
 */
export const StudentAssignmentListItem = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  description: Schema.String,
  status: Schema.String,
  opensAt: Schema.NullOr(Schema.String),
  dueAt: Schema.NullOr(Schema.String),
  stopAtDue: Schema.Boolean,
  progress: AssignmentProgress,
  tasks: Schema.optional(Schema.Array(StudentAssignmentTask)),
}).annotate({ identifier: "JolliApi.StudentAssignmentListItem" })
export interface StudentAssignmentListItem extends Schema.Schema.Type<typeof StudentAssignmentListItem> {}

/** jolliedu `StudentAssignmentList`: open and not turned in, not open yet, and turned in. */
export const StudentAssignmentList = Schema.Struct({
  todo: Schema.Array(StudentAssignmentListItem),
  upcoming: Schema.Array(StudentAssignmentListItem),
  completed: Schema.Array(StudentAssignmentListItem),
}).annotate({ identifier: "JolliApi.StudentAssignmentList" })
export interface StudentAssignmentList extends Schema.Schema.Type<typeof StudentAssignmentList> {}

/** One session a student opened from a part. jolliedu `StudentAssignmentAttempt`, trimmed. */
const StudentAssignmentAttempt = Schema.Struct({
  id: Schema.Number,
  /** The session's public id: the id this client gave it. */
  conversationId: Schema.String,
  countedAt: Schema.NullOr(Schema.String),
  /** Who opened it, at group work, where each member's sessions are their own. Absent at an individual's. */
  startedBy: Schema.optional(Schema.NullOr(Schema.Number)),
})

/** jolliedu `HandedInCommit`: one commit of the project a session reports. */
export const HandedInCommit = Schema.Struct({
  sha: Schema.String,
  shortSha: Schema.String,
  subject: Schema.String,
  committedAt: Schema.String,
  pushed: Schema.Boolean,
}).annotate({ identifier: "JolliApi.HandedInCommit" })
export interface HandedInCommit extends Schema.Schema.Type<typeof HandedInCommit> {}

/** jolliedu `JolliCodeProjectReport`: what this client read of the repository. */
export interface ProjectReport {
  readonly remoteUrl: string | null
  readonly branch: string | null
  readonly commits: ReadonlyArray<HandedInCommit>
}

/** jolliedu `HandedInProject`: the report, with the pull requests the gateway found. */
export const HandedInProject = Schema.Struct({
  remoteUrl: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  commits: Schema.Array(HandedInCommit),
  pullRequests: Schema.Array(Schema.Struct({ url: Schema.String, number: Schema.Number })),
}).annotate({ identifier: "JolliApi.HandedInProject" })
export interface HandedInProject extends Schema.Schema.Type<typeof HandedInProject> {}

/**
 * One chat handed in at a task that takes several chats, up to where it stood then. jolliedu `StudentHandedInChat`,
 * trimmed.
 *
 * ⚠ ANOTHER MEMBER'S OWN SESSION SAYS ONLY WHOSE IT IS AND WHEN. At group work its title and counts are null, but for
 * how much it holds where a submit takes every chat.
 */
export const StudentHandedInChat = Schema.Struct({
  attemptId: Schema.Number,
  /** The last sequence it holds: with `attemptId`, what a turn-in names it by. */
  throughSeq: Schema.Number,
  handedInAt: Schema.String,
  ownerId: Schema.optional(Schema.NullOr(Schema.Number)),
  ownerName: Schema.optional(Schema.NullOr(Schema.String)),
  /** Read only as `true`: anything else says nothing. */
  othersSession: Schema.optional(Schema.Boolean),
  title: Schema.NullOr(Schema.String),
  /** The messages it was handed in with, or holds now where a submit takes every chat; otherwise null for another member's. */
  messageCount: Schema.NullOr(Schema.Number),
  /** The messages written since, which the teacher can't read; null for another member's. */
  newerMessages: Schema.NullOr(Schema.Number),
  /** When it last had a turn: only on a chat a submit now would hand in, at a task that takes every chat. */
  lastActivityAt: Schema.optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "JolliApi.StudentHandedInChat" })
export interface StudentHandedInChat extends Schema.Schema.Type<typeof StudentHandedInChat> {}

/** A chat submitting a task would hand in: with the project the student's own reports, when it goes in with it. */
const ChatToSubmit = Schema.Struct({
  ...StudentHandedInChat.fields,
  project: Schema.optional(Schema.NullOr(HandedInProject)),
}).annotate({ identifier: "JolliApi.ChatToSubmit" })
interface ChatToSubmit extends Schema.Schema.Type<typeof ChatToSubmit> {}

/** What a student handed in for a part. jolliedu `StudentAssignmentSubmission`, trimmed. */
const StudentAssignmentSubmission = Schema.Struct({
  completionKind: Schema.optional(Schema.Literals(["hand_in", "participation"])),
  /** The chat handed in; null when the task was submitted with several, which `chats` lists. */
  attemptId: Schema.NullOr(Schema.Number),
  /** The chats a task that takes several was submitted with, oldest first. Absent from a submission of one chat. */
  chats: Schema.optional(Schema.Array(StudentHandedInChat)),
  submittedAt: Schema.String,
  /** The member who handed it in, at group work; null once they are gone. Absent at an individual's. */
  submittedBy: Schema.optional(Schema.NullOr(Schema.Number)),
  /** That member's name, even after they left the group; null when nameless. Absent from an older gateway. */
  submittedByName: Schema.optional(Schema.NullOr(Schema.String)),
  /** At group work, the handed-in chat is another member's own Jolli Code session. Absent otherwise. */
  othersSession: Schema.optional(Schema.Literal(true)),
})

/**
 * One of the student's own sessions shared into their group's task chat. jolliedu `StudentSharedSessionCard`.
 *
 * ⚠ `state` IS OPEN: a state this client has not heard of reads as frozen, so a new one never makes the assignment
 * unreadable.
 */
const StudentSharedSessionCard = Schema.Struct({
  publicSessionId: Schema.String,
  state: Schema.String,
  frozenAt: Schema.optional(Schema.String),
})

/** One agent part, from the student's side. jolliedu `StudentAgentTask`, trimmed. */
export const StudentAssignmentAgentPart = Schema.Struct({
  id: Schema.Number,
  /** Absent from a server that predates task kinds, where every part is an agent's. */
  kind: Schema.optional(Schema.Literal("agent")),
  assistantId: Schema.Number,
  assistantName: Schema.String,
  assistantBlurb: Schema.String,
  /** Open, as every status here is. */
  assistantStatus: Schema.String,
  turnIn: AssignmentTurnIn,
  reflectionPrompt: Schema.NullOr(Schema.String),
  /** Optional for the reason `tasks` is: absent reads as a web task. */
  workedIn: Schema.optional(Schema.String),
  /**
   * "Chats handed in": `several` at a task that takes several chats, `every` at one whose submit takes every chat
   * started from it. Open, and absent — from a task that takes one, and from a gateway that predates the setting —
   * reads as one.
   */
  chatsHandedIn: Schema.optional(Schema.String),
  /**
   * At a task that takes several chats, the chats handed in now, oldest first: what submitting the task hands in, but
   * at one that takes every chat only those handed in early. Absent at a task that takes one.
   */
  handedInChats: Schema.optional(Schema.Array(StudentHandedInChat)),
  /**
   * At a task that takes every chat, until it is submitted: each chat submitting it now would hand in, as it stands —
   * at group work every member's, whether shared or not. Absent at any other task.
   */
  chatsToSubmit: Schema.optional(Schema.Array(ChatToSubmit)),
  attempts: Schema.Array(StudentAssignmentAttempt),
  submission: Schema.NullOr(StudentAssignmentSubmission),
  owed: Schema.Boolean,
  /** Students may skip it: not needed to turn in. Absent from a server that predates optional tasks. */
  optional: Schema.optional(Schema.Boolean),
  /** Null reads as no wait, so a defensive gateway default does not make the assignment unreadable. */
  orderWait: Schema.optional(Schema.NullOr(Jolli.TaskOrderWait)),
  /**
   * The student's own date on a task with a due date of its own, never later than their date on the assignment. Absent
   * when the task is due with the assignment, and from a gateway that predates task due dates.
   */
  dueAt: Schema.optional(Schema.NullOr(Schema.String)),
  /** It stopped taking the student's work at that date before they handed it in, so it is owed no more. */
  missed: Schema.optional(Schema.Boolean),
  /**
   * At group work, a Jolli Code task's group chat by its public id; null until a member opens it. Absent on any other
   * task, and from a gateway that predates task chats.
   */
  groupChatId: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * At group work, the student's own cards standing in the task's group chat, oldest first. Absent on any other task,
   * and from a gateway that predates hand-in snapshots.
   */
  myCards: Schema.optional(Schema.Array(StudentSharedSessionCard)),
}).annotate({ identifier: "JolliApi.StudentAssignmentAgentPart" })
export interface StudentAssignmentAgentPart extends Schema.Schema.Type<typeof StudentAssignmentAgentPart> {}

/**
 * A part of any other kind — a File upload task, and whatever kind comes after it. jolliedu
 * `StudentFileTask`, trimmed to what every kind carries.
 *
 * ⚠ NO AGENT, SO NEVER WORKED HERE. It is read only so the assignment's dialog can list it as a task
 * done on the web, and count it among the tasks owed before turning in.
 *
 * ⚠ NEVER AN AGENT PART. One that failed its own schema must fail the read, as it did before kinds:
 * taken for this, it would be offered on the web, lose its attempts here, and a hand-in to it would
 * read as not landed.
 */
export const StudentAssignmentOtherPart = Schema.Struct({
  id: Schema.Number,
  kind: Schema.String.check(Schema.makeFilter((kind) => kind !== "agent")),
  name: Schema.String,
  submission: Schema.NullOr(Schema.Struct({ submittedAt: Schema.String })),
  owed: Schema.Boolean,
  /** Students may skip it: not needed to turn in. Absent from a server that predates optional tasks. */
  optional: Schema.optional(Schema.Boolean),
  orderWait: Schema.optional(Schema.NullOr(Jolli.TaskOrderWait)),
  /**
   * The student's own date on a task with a due date of its own, never later than their date on the assignment. Absent
   * when the task is due with the assignment, and from a gateway that predates task due dates.
   */
  dueAt: Schema.optional(Schema.NullOr(Schema.String)),
  /** It stopped taking the student's work at that date before they handed it in, so it is owed no more. */
  missed: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "JolliApi.StudentAssignmentOtherPart" })
export interface StudentAssignmentOtherPart extends Schema.Schema.Type<typeof StudentAssignmentOtherPart> {}

/**
 * One part, from the student's side, by its kind. jolliedu `StudentAssignmentTask`.
 *
 * ⚠ AN AGENT PART IS TRIED FIRST: a part of another kind has none of its agent's fields, and fails it.
 */
export const StudentAssignmentPart = Schema.Union([StudentAssignmentAgentPart, StudentAssignmentOtherPart]).annotate({
  identifier: "JolliApi.StudentAssignmentPart",
})
export type StudentAssignmentPart = typeof StudentAssignmentPart.Type

/** A course group as a student's assignment names it: its seated members, in the order they joined. */
const StudentAssignmentGroup = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  members: Schema.Array(Schema.Struct({ id: Schema.Number, name: Schema.NullOr(Schema.String) })),
  /**
   * Where the work is turned in only once every member has said it's ready: each member who has to, and when they did.
   * Absent where one member turns in for everyone, and from a gateway that predates it.
   */
  ready: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.Number, readyAt: Schema.NullOr(Schema.String) }))),
})

/**
 * One assignment as its student sees it. jolliedu `StudentAssignment`, trimmed.
 *
 * ⚠ `parts` ARE THE LIVE PARTS IN WORKSHEET ORDER, so a part's place in it is the "Task 2" the gateway
 * names it by in a hand-in preview.
 */
export const StudentAssignment = Schema.Struct({
  id: Schema.Number,
  courseId: Schema.Number,
  title: Schema.String,
  description: Schema.String,
  opensAt: Schema.NullOr(Schema.String),
  dueAt: Schema.NullOr(Schema.String),
  stopAtDue: Schema.Boolean,
  status: Schema.String,
  progress: AssignmentProgress,
  authorName: Schema.NullOr(Schema.String),
  /** The student's group, at group work: whose the work is. Absent at an individual's assignment. */
  group: Schema.optional(StudentAssignmentGroup),
  parts: Schema.Array(StudentAssignmentPart),
}).annotate({ identifier: "JolliApi.StudentAssignment" })
export interface StudentAssignment extends Schema.Schema.Type<typeof StudentAssignment> {}

/**
 * jolliedu `AssignmentSummaryDraft`: the summary written, or why none could be.
 *
 * ⚠ `reason` IS OPEN: a failure this client has not heard of is still a failure.
 */
const SummaryDraft = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready"), throughSeq: Schema.Number, summary: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), throughSeq: Schema.Number, reason: Schema.String }),
])

/**
 * jolliedu `JolliCodeHandInSharedSession`: a session shared into a group's task chat, as a hand-in preview names it.
 *
 * ⚠ `state` IS OPEN, read as frozen unless it is `live`.
 */
const HandInSharedSession = Schema.Struct({
  ownerId: Schema.Number,
  ownerName: Schema.String,
  title: Schema.String,
  messageCount: Schema.Number,
  state: Schema.String,
  frozenAt: Schema.optional(Schema.String),
  /** On a frozen one: the messages written since it was frozen, which the hand-in will not hold. */
  newerMessages: Schema.optional(Schema.Number),
  /** The student handing in shared it: another of their own sessions. Absent for a classmate's. */
  yours: Schema.optional(Schema.Literal(true)),
})

/** jolliedu `JolliCodeHandInPreview`: what handing a session in would hand in, for the student to approve. */
export const HandInPreview = Schema.Struct({
  assignmentTitle: Schema.String,
  taskTitle: Schema.String,
  /** The student's due date on the task, the assignment's when it has none of its own. Absent from an older gateway. */
  dueAt: Schema.optional(Schema.NullOr(Schema.String)),
  staffLabel: Schema.String,
  messageCount: Schema.Number,
  throughSeq: Schema.Number,
  includes: AssignmentTurnIn,
  summary: Schema.NullOr(SummaryDraft),
  reflectionPrompt: Schema.NullOr(Schema.String),
  reflection: Schema.NullOr(Schema.String),
  project: Schema.NullOr(HandedInProject),
  /** At a group's task, the group handed in for, as it stands now. Absent at an individual's, and from an older gateway. */
  group: Schema.optional(StudentAssignmentGroup),
  /**
   * At a group's task, the sessions shared into the group's task chat that the hand-in would freeze with it, the one
   * handed in aside. Absent at an individual's, and from a gateway that predates hand-in snapshots.
   */
  sharedSessions: Schema.optional(Schema.Array(HandInSharedSession)),
  /** At a group's task, the members, the one handing in aside, who shared no session. Absent where `sharedSessions` is. */
  notShared: Schema.optional(Schema.Array(Schema.Number)),
}).annotate({ identifier: "JolliApi.HandInPreview" })
export interface HandInPreview extends Schema.Schema.Type<typeof HandInPreview> {}

/** The token a preview answers with, which the write it previews must send back. */
const PreviewToken = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}(?:\.\d+-\d+)*$/))

/**
 * jolliedu `HandInChatPreview`: what handing in one chat, at a task that takes several, would let the teacher read.
 * Handing it in does not submit the task.
 */
export const HandInChatPreview = Schema.Struct({
  previewToken: PreviewToken,
  group: Schema.optional(StudentAssignmentGroup),
  assignmentTitle: Schema.String,
  taskTitle: Schema.String,
  dueAt: Schema.NullOr(Schema.String),
  staffLabel: Schema.String,
  messageCount: Schema.Number,
  throughSeq: Schema.Number,
  project: Schema.NullOr(HandedInProject),
  /** The copy of this chat handed in before, which this one replaces; null when there is none. */
  replaces: Schema.NullOr(StudentHandedInChat),
  /** The task's other chats already handed in. */
  alreadyHandedIn: Schema.Array(StudentHandedInChat),
}).annotate({ identifier: "JolliApi.HandInChatPreview" })
export interface HandInChatPreview extends Schema.Schema.Type<typeof HandInChatPreview> {}

/**
 * jolliedu `SubmitChatsPreview`: what submitting a task that takes several chats would hand in — every chat as it
 * was last handed in, or as it stands now at a task that takes every chat, and the task's one reflection.
 */
export const SubmitChatsPreview = Schema.Struct({
  previewToken: PreviewToken,
  group: Schema.optional(StudentAssignmentGroup),
  assignmentTitle: Schema.String,
  taskTitle: Schema.String,
  dueAt: Schema.NullOr(Schema.String),
  staffLabel: Schema.String,
  includes: AssignmentTurnIn,
  /** With the project each of the student's own reports: at a task that takes every chat it goes in with this submit. */
  chats: Schema.Array(ChatToSubmit),
  reflectionPrompt: Schema.NullOr(Schema.String),
  reflection: Schema.NullOr(Schema.String),
  /** As on `HandInPreview`: absent is not empty. */
  sharedSessions: Schema.optional(Schema.Array(HandInSharedSession)),
  notShared: Schema.optional(Schema.Array(Schema.Number)),
}).annotate({ identifier: "JolliApi.SubmitChatsPreview" })
export interface SubmitChatsPreview extends Schema.Schema.Type<typeof SubmitChatsPreview> {}

/**
 * jolliedu `JolliCodeHandInResult`: the part as it now stands, and how many required tasks are still to
 * hand in. An optional task is never counted: none left means the assignment can be turned in.
 */
export const HandInResult = Schema.Struct({
  part: StudentAssignmentAgentPart,
  owedCount: Schema.Number,
}).annotate({ identifier: "JolliApi.HandInResult" })
export interface HandInResult extends Schema.Schema.Type<typeof HandInResult> {}

// ── The calls ───────────────────────────────────────────────────────────────────────────────────

const retry = Schedule.exponential(200).pipe(Schedule.jittered)

const get = Effect.fn("Jolli.get")(function* <A, I>(
  request: GatewayRequest,
  path: string,
  schema: Schema.Codec<A, I>,
  headers: Readonly<Record<string, string>> = {},
) {
  const http = HttpClient.filterStatusOk(
    (yield* HttpClient.HttpClient).pipe(
      HttpClient.retryTransient({ retryOn: "errors-and-responses", times: 2, schedule: retry }),
    ),
  )
  return yield* HttpClientRequest.get(new URL(path, request.origin).toString()).pipe(
    HttpClientRequest.bearerToken(request.token),
    HttpClientRequest.setHeader("User-Agent", Brand.userAgent()),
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
      const response = typeof cause === "object" && cause !== null && "response" in cause ? cause.response : undefined
      const status =
        typeof response === "object" && response !== null && "status" in response ? response.status : undefined
      return Effect.fail(
        new JolliApiError({
          path,
          ...(typeof status === "number" ? { status } : {}),
          message: `Jolli request failed: GET ${path}`,
          cause,
        }),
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
      ...(refusal?.retryAfter === undefined ? {} : { retryAfter: refusal.retryAfter }),
      ...(status === undefined ? {} : { status }),
      ...(refusal?.code === undefined ? {} : { code: refusal.code }),
      ...(refusal?.explanation === undefined ? {} : { explanation: refusal.explanation }),
      ...(refusal?.orderWait === undefined ? {} : { orderWait: refusal.orderWait }),
      message: `Jolli request failed: ${method} ${path}`,
      cause,
    })
  const response = yield* HttpClientRequest.make(method)(url).pipe(
    HttpClientRequest.bearerToken(request.token),
    HttpClientRequest.setHeader("User-Agent", Brand.userAgent()),
    request.tenantSlug ? HttpClientRequest.setHeader("x-tenant-slug", request.tenantSlug) : (r) => r,
    // After the home tenant's header, so the scope's tenant wins rather than being appended to it.
    HttpClientRequest.setHeaders(orgScopeHeaders(request.scope)),
    HttpClientRequest.setHeaders(headers),
    body === undefined ? Effect.succeed : HttpClientRequest.bodyJson(body),
    Effect.flatMap((r) => http.execute(r)),
    Effect.timeout(timeout),
    Effect.mapError((cause) => failed(cause)),
  )
  if (response.status >= 200 && response.status < 300) {
    const decode =
      response.status === 204
        ? Schema.decodeUnknownEffect(schema)(undefined)
        : HttpClientResponse.schemaBodyJson(schema)(response)
    return yield* decode.pipe(Effect.mapError((cause) => failed(cause, response.status)))
  }
  const refusal = yield* response.json.pipe(
    Effect.map(refusalOf),
    Effect.orElseSucceed(() => undefined),
  )
  const header = response.status === 429 ? response.headers["retry-after"]?.trim() : undefined
  const retryAfter = header !== undefined && /^\d+$/.test(header) ? Number(header) : undefined
  return yield* Effect.fail(
    failed(undefined, response.status, {
      ...refusal,
      ...(retryAfter === undefined || !Number.isSafeInteger(retryAfter) ? {} : { retryAfter }),
    }),
  )
})

/** The `code` and the student's sentence (`error`) a refusal's body carries, each when it is a string. */
function refusalOf(json: unknown) {
  if (typeof json !== "object" || json === null) return undefined
  return {
    ...("code" in json && typeof json.code === "string" ? { code: json.code } : {}),
    ...("error" in json && typeof json.error === "string" ? { explanation: json.error } : {}),
    ...("code" in json &&
    json.code === "task_order_waiting" &&
    "taskId" in json &&
    typeof json.taskId === "number" &&
    Number.isSafeInteger(json.taskId) &&
    json.taskId > 0 &&
    "taskName" in json &&
    typeof json.taskName === "string" &&
    // Without a name the order copy would be a broken sentence; the gateway's own wording says it instead.
    json.taskName.trim() !== ""
      ? { orderWait: { taskId: json.taskId, taskName: json.taskName } }
      : {}),
  }
}

/**
 * Every course the signed-in user can see in every org they belong to, each tagged with its org.
 * NOT only theirs — see `CourseListItem.viewerRole`.
 *
 * ⚠ ASK IT UNSCOPED. The answer names as `home` the org the request ran in, and a scoped read
 * answers as if the scope were home; the catalogue reads `home` to keep home ids bare.
 */
export const fetchMyCourses = (request: GatewayRequest) => get(request, "/api/me/courses", MyCourses)

/** The home org's courses alone, untagged: the list a server without {@link fetchMyCourses}'s `home` still answers. */
export const fetchCourses = (request: GatewayRequest) => get(request, "/api/courses", Schema.Array(CourseListItem))

/** The server stores private instructions and returns only an immutable message reference. */
export type SkillInvocationSource = { readonly messageId: string; readonly toolIndex: number }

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

export const ForkedSkillReference = Schema.Struct({ sourceMessageId: Schema.Number, reference: CourseSkillReference })
export type ForkedSkillReference = typeof ForkedSkillReference.Type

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
  get(request, `/api/agent/convos/${encodeURIComponent(sessionID)}/skills`, Schema.Array(CourseSkillChoice))

/**
 * The MCP servers the tenant wants a Jolli Code session to connect to, keyed by server name. Each
 * entry stays unknown here: the config loader decides what a usable entry looks like.
 */
export const fetchMcpConfig = (request: GatewayRequest) =>
  get(request, "/api/jollicode/mcp-config", Schema.Struct({ mcp: Schema.Record(Schema.String, Schema.Unknown) }))

const EgressRegex = Schema.Struct({ source: Schema.String, flags: Schema.String })
const EgressWords = Schema.Array(Schema.String)

/** jolliedu adds rule fields in a new schema. Never drop part of the content identified by the revision. */
export const EgressRuleData = Schema.Struct({
  prefixedSecrets: Schema.Array(EgressRegex),
  assignment: EgressRegex,
  urlPassword: EgressRegex,
  privateKeyBlock: EgressRegex,
  keyBodyLine: EgressRegex,
  secretNameWords: EgressWords,
  structuralKeyWords: EgressWords,
  weakSecretNameWords: EgressWords,
  secretEncodingWords: EgressWords,
  secretQualifierWords: EgressWords,
  twoWordQualifiers: EgressWords,
  pathOrAddress: EgressRegex,
  placeholder: EgressRegex,
  minAssignedLength: Schema.Number,
  maxValuesPerResult: Schema.Number,
  networkPrograms: EgressWords,
  wrappers: Schema.Array(Schema.Struct({ name: Schema.String, valued: EgressWords, operands: Schema.Number })),
  reservedWords: EgressWords,
  shells: EgressWords,
  shellValuedOptions: EgressWords,
  powerShells: EgressWords,
  powerShellCommand: EgressRegex,
  powerShellValuedOptions: EgressWords,
  powerShellUnreadableOptions: EgressWords,
  gitRemoteCommands: EgressWords,
  gitValuedOptions: EgressWords,
  maxShellDepth: Schema.Number,
  refusalBodies: Schema.Struct({ refused: Schema.String, closed: Schema.String, unchecked: Schema.String }),
}).annotate({ identifier: "JolliApi.EgressRuleData", parseOptions: { onExcessProperty: "error" } })
export interface EgressRuleData extends Schema.Schema.Type<typeof EgressRuleData> {}

/** jolliedu's shared egress vector: one case every engine reading the table must agree on. */
export const EgressVector = Schema.Struct({
  name: Schema.String,
  minEngine: Schema.Number,
  maxEngine: Schema.optionalKey(Schema.Number),
  toolResults: EgressWords,
  askerTexts: EgressWords,
  agentTexts: Schema.optionalKey(EgressWords),
  inherited: Schema.optionalKey(EgressWords),
  outlet: Schema.Struct({ tool: Schema.String, args: Schema.Unknown }),
  expectSecrets: EgressWords,
  expectMatched: Schema.Boolean,
  expectUnchecked: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "JolliApi.EgressVector" })

/**
 * The rule table the gateway runs now, with the vectors its engine passes.
 *
 * ⚠ `revision` IS 16 LOWER-CASE HEX, AS A REPORT MUST NAME IT. Anything else is no revision a report
 * could name, so the answer does not decode.
 */
export const EgressRules = Schema.Struct({
  schemaVersion: Schema.Number,
  revision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/)),
  rules: EgressRuleData,
  vectors: Schema.Array(EgressVector),
}).annotate({ identifier: "JolliApi.EgressRules" })
export interface EgressRules extends Schema.Schema.Type<typeof EgressRules> {}

/** Fetch the snapshot named by a step. A schema-only request follows the gateway's rollback switch. */
export const fetchEgressRules = (request: GatewayRequest, schema: number, revision?: string) => {
  const query = new URLSearchParams({ schema: String(schema) })
  if (revision !== undefined) query.set("revision", revision)
  return get(request, `/api/jollicode/egress/rules?${query}`, EgressRules)
}

/** The session a data rule lookup is for, as its course binding names it. */
export interface EgressSessionQuery {
  readonly session: string
  readonly space: number
  readonly agent: number
}

const EGRESS_MODE = Schema.Literals(["off", "shadow", "enforce", "unknown"])

/** Read the organization's egress mode for a student subtask or a step missing its policy header. */
export const fetchEgressMode = (request: GatewayRequest) =>
  get(request, "/api/jollicode/egress/mode", Schema.Struct({ mode: EGRESS_MODE }))

/**
 * Read the mode and the data rule device set a session's step would be admitted with, for a step missing its policy
 * header: `org` is the set's revision or `none`, with `org_grant` to download it. A gateway from before data rules on
 * the machine answers the session form as the bare one, with no `org`: it has no set to name.
 */
export const fetchEgressSessionMode = (request: GatewayRequest, query: EgressSessionQuery) =>
  get(
    request,
    `/api/jollicode/egress/mode?${new URLSearchParams({ session: query.session, space: String(query.space), agent: String(query.agent) })}`,
    Schema.Struct({
      mode: EGRESS_MODE,
      org: Schema.optional(Schema.String.check(Schema.isPattern(/^(?:none|[0-9a-f]{16})$/))),
      org_grant: Schema.optional(Schema.String),
    }),
  )

/**
 * One rule of a data rule device set, as `GET /org-rules` serves it. Every field the gateway hashes is declared, since
 * a field left out here would be dropped and the set would no longer hash to its revision. A built-in entry's validator
 * is read as any name or none: whether this engine runs it, at that version, is the compiler's to say.
 */
const EgressDeviceRule = Schema.Struct({
  id: Schema.Number,
  title: Schema.String,
  countsTypedText: Schema.Boolean,
  match: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("phrases"), phrases: Schema.Array(Schema.Array(Schema.String)) }),
    Schema.Struct({ kind: Schema.Literal("pattern"), pattern: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal("built_in"),
      catalogId: Schema.String,
      patterns: Schema.Array(Schema.String),
      validator: Schema.NullOr(Schema.String),
      validatorVersion: Schema.NullOr(Schema.Number),
    }),
  ]),
})

/** A data rule device set, as the gateway serves the revision a step named. */
export const EgressDeviceSet = Schema.Struct({
  revision: Schema.String,
  schemaVersion: Schema.Number,
  rules: Schema.Array(EgressDeviceRule),
  institution: Schema.String,
}).annotate({ identifier: "JolliApi.EgressDeviceSet" })
export interface EgressDeviceSet extends Schema.Schema.Type<typeof EgressDeviceSet> {}

/**
 * Download the data rule device set of `revision` for a session, with the grant its step's response carried. The grant
 * goes in a header, never in the address, so it is not logged with it.
 */
export const fetchEgressDeviceSet = (
  request: GatewayRequest,
  query: EgressSessionQuery & { readonly revision: string; readonly grant: string },
) =>
  get(
    request,
    `/api/jollicode/egress/org-rules?${new URLSearchParams({ session: query.session, space: String(query.space), agent: String(query.agent), revision: query.revision })}`,
    EgressDeviceSet,
    { "x-jolli-egress-grant": query.grant },
  )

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

/** The `live` assistants of one course, default first. 404 means "no permission" OR "no course". */
export const fetchAssistantChoices = (request: GatewayRequest, courseId: number) =>
  get(request, `/api/courses/${courseId}/assistant-choices`, Schema.Array(CourseAssistantChoice))

/**
 * A chat model with its owning provider's wire protocol denormalised onto it.
 *
 * ⚠ `protocol` IS NOT ON THE WIRE `AgentModel` — jolliedu declares it on the
 * `AgentModelProvider` group and every model inside that group inherits it. The
 * wire schema stays faithful to what the gateway returns; this shape is what
 * downstream code (`toProviderModels`, `modelKey`) needs to route one call to
 * the right upstream SDK.
 */
export interface CatalogModel extends AgentModel {
  readonly protocol: string
  /**
   * The owning provider's display name (e.g. `Anthropic`), which pickers group by.
   *
   * ⚠ OPTIONAL BECAUSE SCHEMA-2 CACHE FILES PREDATE IT. Such a snapshot still routes correctly, and
   * `toProviderModels` labels its groups with the protocol (`openai`) until the next refresh, so it
   * is not worth a schema bump that would throw an offline student's whole catalogue away. Without
   * that fallback the group would be labelled with its provider id.
   */
  readonly vendor?: string
}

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

export const cancelCodingAttempt = (
  request: GatewayRequest,
  sessionID: string,
  attempt: { readonly turnId: string; readonly clientAttemptId: string },
) =>
  send(
    request,
    "POST",
    `/api/agent/convos/${encodeURIComponent(sessionID)}/coding-attempts/cancel`,
    Schema.Void,
    attempt,
    "5 seconds",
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
    })),
  )

/** What a task's hand-in names: the session, the student's reflection, the project as this machine read it. */
export interface HandInInput {
  readonly courseId: number
  readonly assignmentId: number
  readonly partId: number
  readonly publicSessionId: string
  readonly reflection?: string
  readonly project?: ProjectReport
}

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
export const handIn = (request: GatewayRequest, input: HandInInput & { readonly throughSeq: number }) =>
  send(
    request,
    "POST",
    `${partOf(input.courseId, input.assignmentId, input.partId)}/jolli-code/hand-in`,
    HandInResult,
    { ...handInBody(input), throughSeq: input.throughSeq },
    "30 seconds",
    { [JOLLI_CODE_PARTICIPATION_HEADER]: JOLLI_CODE_PARTICIPATION_VERSION },
  )

/** What handing in one chat names, at a task that takes several: the session, and the project as this machine read it. */
export interface HandInChatInput {
  readonly courseId: number
  readonly assignmentId: number
  readonly partId: number
  readonly publicSessionId: string
  readonly project?: ProjectReport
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

/**
 * What submitting such a task names: the session the student asks from, and their reflection. At one that takes every
 * chat, this one goes in as it stands, so the project as this machine read it too.
 */
export interface SubmitChatsInput {
  readonly courseId: number
  readonly assignmentId: number
  readonly partId: number
  readonly publicSessionId: string
  readonly reflection?: string
  readonly project?: ProjectReport
}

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
 * `expectedGroup` is what the student was told where a group's work waits for every member to say it's ready: who is in
 * the group, and whether this turns the work in or only says they are ready. The gateway refuses it when either has
 * changed by then.
 */
export const turnInAssignment = (
  request: GatewayRequest,
  input: {
    courseId: number
    assignmentId: number
    handIn?: ReadonlyArray<Jolli.AssignmentTurnInTask>
    expectedGroup?: Jolli.AssignmentExpectedGroup
  },
) =>
  send(
    request,
    "POST",
    `${assignmentsOf(input.courseId)}/${input.assignmentId}/turn-in`,
    StudentAssignment,
    input.handIn?.length || input.expectedGroup
      ? {
          ...(input.handIn?.length ? { handIn: input.handIn } : {}),
          ...(input.expectedGroup ? { expectedGroup: input.expectedGroup } : {}),
        }
      : undefined,
    input.handIn?.length ? "30 seconds" : undefined,
  )

/** Whether the school collects tool activity, and the `since` that dates it; `since` is null while off. */
export const ToolEventSettings = Schema.Struct({ enabled: Schema.Boolean, since: Schema.NullOr(Schema.String) })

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
 * This device's clock as it sends a batch, so the gateway can measure how far it is off and move the batch's times
 * onto its own clock: a report from a clock hours fast or slow then still pairs with the gateway's record of the call.
 * A header rather than a body key, as the gateway reads the body strictly: one that does not know it ignores it.
 */
export const TOOL_EVENTS_SENT_AT_HEADER = "x-jolli-sent-at"

/**
 * Sends one batch; `sentAt` is this device's clock, in epoch milliseconds, as it sends it. A time that is no date (not
 * finite, or past what a `Date` holds) sends no header, as an older client does: the gateway then stores the batch's
 * times as they are.
 */
export const sendToolEvents = (
  request: GatewayRequest,
  body: { readonly events: ReadonlyArray<ToolEvent>; readonly dropped: number },
  sentAt: number,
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
      undefined,
      Number.isFinite(date.getTime()) ? { [TOOL_EVENTS_SENT_AT_HEADER]: date.toISOString() } : {},
    )
  })
