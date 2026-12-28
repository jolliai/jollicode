import { Option, Schema } from "effect"
import { Jolli } from "@opencode/schema/jolli"
import type { OrgScope } from "./org-scoped-id.js"

export class JolliApiError extends Schema.TaggedError<JolliApiError>()("Jolli.ApiError", {
  path: Schema.String,
  /** The response or locally synthesized failure status used by admission and recovery. */
  status: Schema.optional(Schema.Number),
  /** An observed HTTP response status; local transport failures and account changes leave it unset. */
  responseStatus: Schema.optional(Schema.Number),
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
  /** Whole seconds the gateway asked the client to wait, from `Retry-After` on a 429. */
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
 * as a header instead. Construct this value with Core's `gatewayRequest`, which validates the
 * origin and separates the tenant slug.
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
 * tell which org is home, so Core's catalogue loader rejects such an answer.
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

export const AgentModelProvider = Schema.Struct({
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
export const ConversationShareRow = Schema.Union([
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
 * is stale. Per-session share reads use Core's `fetchConversationShares`.
 */
export const ConversationDetail = Schema.Struct({ visibility: ConversationVisibility })

/**
 * The one field of the detail `POST /api/agent/convos` answers with that this client reads: the
 * opener, with the student's and teacher's names already put in.
 *
 * ⚠ EVERY LEVEL IS OPTIONAL, AND AN ABSENT OPENER IS A SUCCESS. The server still creates the
 * conversation without one when the school has AI switched off, the generator is saturated, or it
 * failed — and the student then simply starts typing, as on the web.
 */
export const OpenedConversation = Schema.Struct({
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
export const StartedTaskSession = Schema.Struct({
  ...OpenedConversation.fields,
  courseId: Schema.Number,
  courseAssistantId: Schema.Number,
  groupId: Schema.optionalKey(Schema.Number),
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
export const AssignmentProgress = Schema.Struct({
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
export const StudentAssignmentAttempt = Schema.Struct({
  id: Schema.Number,
  /** The session's public id: the id this client gave it. */
  conversationId: Schema.String,
  countedAt: Schema.NullOr(Schema.String),
  /** Who opened it, at group work, where each member's sessions are their own. Absent at an individual's task. */
  startedBy: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})

/**
 * One chat handed in at a task that takes several chats, up to where it stood then. jolliedu `StudentHandedInChat`,
 * trimmed.
 *
 * ⚠ ANOTHER MEMBER'S OWN SESSION SAYS ONLY WHOSE IT IS AND WHEN. At group work its title and counts are null.
 */
export const StudentHandedInChat = Schema.Struct({
  attemptId: Schema.Number,
  /** The last sequence it holds: with `attemptId`, what a turn-in names it by. */
  throughSeq: Schema.Number,
  handedInAt: Schema.String,
  ownerId: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  ownerName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Read only as `true`: anything else says nothing. */
  othersSession: Schema.optionalKey(Schema.Boolean),
  title: Schema.NullOr(Schema.String),
  /** The messages it was handed in with; null for another member's. */
  messageCount: Schema.NullOr(Schema.Number),
  /** The messages written since, which the teacher can't read; null for another member's. */
  newerMessages: Schema.NullOr(Schema.Number),
  /** When it last had a turn: only on a chat a submit now would hand in, at a task that takes every chat. */
  lastActivityAt: Schema.optional(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "JolliApi.StudentHandedInChat" })

export interface StudentHandedInChat extends Schema.Schema.Type<typeof StudentHandedInChat> {}

/** What a student handed in for a part. jolliedu `StudentAssignmentSubmission`, trimmed. */
export const StudentAssignmentSubmission = Schema.Struct({
  completionKind: Schema.optional(Schema.Literals(["hand_in", "participation"])),
  /** The chat handed in; null when the task was submitted with several, which `chats` lists. */
  attemptId: Schema.NullOr(Schema.Number),
  /** The chats a task that takes several was submitted with, oldest first. Absent from a submission of one chat. */
  chats: Schema.optionalKey(Schema.Array(StudentHandedInChat)),
  submittedAt: Schema.String,
  /** The member who handed it in, at group work; null once they are gone. Absent at an individual's task. */
  submittedBy: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /** That member's name, even after they left the group; null when nameless. Absent from an older gateway. */
  submittedByName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * At group work, the handed-in chat is another member's own Jolli Code session. Absent otherwise, and from an older
   * gateway. Read only as `true`: anything else says nothing.
   */
  othersSession: Schema.optionalKey(Schema.Boolean),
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
  chatsToSubmit: Schema.optional(Schema.Array(StudentHandedInChat)),
  attempts: Schema.Array(StudentAssignmentAttempt),
  submission: Schema.NullOr(StudentAssignmentSubmission),
  owed: Schema.Boolean,
  /** Students may skip it: not needed to turn in. Absent from a server that predates optional tasks. */
  optional: Schema.optional(Schema.Boolean),
  /** Null reads as no wait, so a defensive gateway default does not make the assignment unreadable. */
  orderWait: Schema.optional(Schema.NullOr(Jolli.TaskOrderWait)),
  /**
   * The student's own date on a task with a due date of its own, never later than their date on the assignment. Absent
   * when the task is due with the assignment, and from a gateway that predates task due dates; null is read as absent.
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
  submission: Schema.NullOr(
    Schema.Struct({
      submittedAt: Schema.String,
      submittedBy: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      submittedByName: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
  owed: Schema.Boolean,
  /** Students may skip it: not needed to turn in. Absent from a server that predates optional tasks. */
  optional: Schema.optional(Schema.Boolean),
  orderWait: Schema.optional(Schema.NullOr(Jolli.TaskOrderWait)),
  /**
   * The student's own date on a task with a due date of its own, never later than their date on the assignment. Absent
   * when the task is due with the assignment, and from a gateway that predates task due dates; null is read as absent.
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

/**
 * One assignment as its student sees it. jolliedu `StudentAssignment`, trimmed.
 *
 * ⚠ `parts` ARE THE LIVE PARTS IN WORKSHEET ORDER, so a part's place in it is the "Task 2" the gateway
 * names it by in a hand-in preview.
 */
const AssignmentGroup = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  members: Schema.Array(Schema.Struct({ id: Schema.Number, name: Schema.NullOr(Schema.String) })),
  checksTurnInMembers: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Where the work is turned in only once every member has said it's ready: each member who has to, and when they did.
   * Absent where one member turns in for everyone, and from a gateway that predates it.
   */
  ready: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.Number, readyAt: Schema.NullOr(Schema.String) }))),
})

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
  group: Schema.optionalKey(AssignmentGroup),
  parts: Schema.Array(StudentAssignmentPart),
}).annotate({ identifier: "JolliApi.StudentAssignment" })

export interface StudentAssignment extends Schema.Schema.Type<typeof StudentAssignment> {}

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
 * jolliedu `AssignmentSummaryDraft`: the summary written, or why none could be.
 *
 * ⚠ `reason` IS OPEN: a failure this client has not heard of is still a failure.
 */
export const SummaryDraft = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready"), throughSeq: Schema.Number, summary: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), throughSeq: Schema.Number, reason: Schema.String }),
])

/**
 * The gateway's proof of what a preview showed, sent back unchanged. At a task that takes every chat it also names each
 * chat the preview listed, and where it ended.
 */
const PreviewToken = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}(?:\.\d+-\d+)*$/))

/**
 * jolliedu `JolliCodeHandInSharedSession`: a session shared into a group's task chat, as a hand-in preview names it.
 *
 * ⚠ `state` IS OPEN, read as frozen unless it is `live`, so a state this client has not heard of never makes the
 * preview unreadable.
 */
export const HandInSharedSession = Schema.Struct({
  ownerId: Schema.Number,
  ownerName: Schema.String,
  title: Schema.String,
  messageCount: Schema.Number,
  state: Schema.String,
  frozenAt: Schema.optionalKey(Schema.String),
  /** On a frozen one: the messages written since it was frozen, which the hand-in will not hold. */
  newerMessages: Schema.optionalKey(Schema.Number),
  /** The student handing in shared it: another of their own sessions. Absent for a classmate's. */
  yours: Schema.optionalKey(Schema.Boolean),
}).annotate({ identifier: "JolliApi.HandInSharedSession" })

export interface HandInSharedSession extends Schema.Schema.Type<typeof HandInSharedSession> {}

/** jolliedu `JolliCodeHandInPreview`: what handing a session in would hand in, for the student to approve. */
export const HandInPreview = Schema.Struct({
  previewToken: Schema.optionalKey(PreviewToken),
  group: Schema.optionalKey(AssignmentGroup),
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
  /**
   * At a group's task, the sessions shared into the group's task chat that the hand-in would freeze with it, the one
   * handed in aside.
   *
   * ⚠ ABSENT IS NOT EMPTY. Absent at an individual's task and from a gateway that predates hand-in snapshots, which
   * hands in nothing beside the session; an empty array is a group whose chat goes in with no session shared into it.
   */
  sharedSessions: Schema.optionalKey(Schema.Array(HandInSharedSession)),
  /** At a group's task, the members, the one handing in aside, who shared no session. Absent where `sharedSessions` is. */
  notShared: Schema.optionalKey(Schema.Array(Schema.Number)),
}).annotate({ identifier: "JolliApi.HandInPreview" })

export interface HandInPreview extends Schema.Schema.Type<typeof HandInPreview> {}

/**
 * jolliedu `HandInChatPreview`: what handing in one chat, at a task that takes several, would let the teacher read.
 * Handing it in does not submit the task.
 */
export const HandInChatPreview = Schema.Struct({
  previewToken: PreviewToken,
  group: Schema.optionalKey(AssignmentGroup),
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
  group: Schema.optionalKey(AssignmentGroup),
  assignmentTitle: Schema.String,
  taskTitle: Schema.String,
  dueAt: Schema.NullOr(Schema.String),
  staffLabel: Schema.String,
  includes: AssignmentTurnIn,
  /** With the project each of the student's own reports: at a task that takes every chat it goes in with this submit. */
  chats: Schema.Array(
    Schema.Struct({ ...StudentHandedInChat.fields, project: Schema.optional(Schema.NullOr(HandedInProject)) }),
  ),
  reflectionPrompt: Schema.NullOr(Schema.String),
  reflection: Schema.NullOr(Schema.String),
  /** As on `HandInPreview`: absent is not empty. */
  sharedSessions: Schema.optionalKey(Schema.Array(HandInSharedSession)),
  notShared: Schema.optionalKey(Schema.Array(Schema.Number)),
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

/** The `code` and the student's sentence (`error`) a refusal's body carries, each when it is a string. */
export function refusalOf(json: unknown) {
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

/** The server stores private instructions and returns only an immutable message reference. */
export type SkillInvocationSource = { readonly messageId: string; readonly toolIndex: number }

export const ForkedSkillReference = Schema.Struct({ sourceMessageId: Schema.Number, reference: CourseSkillReference })

export type ForkedSkillReference = typeof ForkedSkillReference.Type

export const EgressRegex = Schema.Struct({ source: Schema.String, flags: Schema.String })

export const EgressWords = Schema.Array(Schema.String)

/** jolliedu adds rule fields in a new schema. Never drop part of the content identified by the revision. */
const EgressRuleShape = Schema.Struct({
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
})

const decodeRuleShape = Schema.decodeUnknownOption(EgressRuleShape, { onExcessProperty: "error" })

// Check the original nested data before Struct decoding can strip unknown rule fields.
export const EgressRuleData = Schema.Unknown.check(Schema.makeFilter((value) => Option.isSome(decodeRuleShape(value))))
  .pipe(Schema.decodeTo(EgressRuleShape))
  .annotate({ identifier: "JolliApi.EgressRuleData" })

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
  // Engine 9 leaves an opaque call unchecked without reporting a match. Dropping it would read those cases as negatives.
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

const EgressMode = Schema.Literals(["off", "shadow", "enforce", "unknown"])

/**
 * The mode and the data rule device set a session's step would be admitted with, for a step missing its policy header:
 * `org` is the set's revision or `none`, with `org_grant` to download it. A gateway from before data rules on the
 * machine answers the session form as the bare one, with no `org`: it has no set to name.
 */
export const EgressSessionMode = Schema.Struct({
  mode: EgressMode,
  org: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?:none|[0-9a-f]{16})$/))),
  org_grant: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "JolliApi.EgressSessionMode" })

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

/** What handing in one chat names, at a task that takes several: the session, and the project as this machine read it. */
export interface HandInChatInput {
  readonly courseId: number
  readonly assignmentId: number
  readonly partId: number
  readonly publicSessionId: string
  readonly project?: ProjectReport
}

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

/** What a task's hand-in names: the session, the student's reflection, the project as this machine read it. */
export interface HandInInput {
  readonly courseId: number
  readonly assignmentId: number
  readonly partId: number
  readonly publicSessionId: string
  readonly reflection?: string
  readonly project?: ProjectReport
}

export * as GatewayWire from "./gateway-wire.js"
