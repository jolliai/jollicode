import {
  assignmentViewer,
  createChat,
  groupChatFailure,
  knownGroupHome,
  listChats,
  openChat,
  openTaskChat,
  people,
  performAction,
  readSharedSession,
  sharedSessionFailure,
} from "@opencode-ai/core/jolli/group-chat"
import { readJolliReference } from "@opencode-ai/core/jolli/reference"
import {
  chatMaterials,
  chatFeatures,
  chatShares,
  changeChatShare,
  uploadChatAttachment,
  downloadChatAttachment,
  chatAttachmentStatus,
  voiceRequest,
} from "@opencode-ai/core/jolli/group-chat-resources"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { canReadOffline, groupChatOwner, offlineCredentialFailure } from "@opencode-ai/core/jolli/group-chat-cache"
import {
  configureGroupChats,
  currentGroupChatRequest,
  groupChatAccess,
  groupChatRequestAs,
  withGroupChatAuth,
  watchGroupChat,
  sendGroupChatMessage,
} from "@/jolli/group-chat"
/**
 * ⚠ THE MAPPING HAPPENS HERE SO THE RENDERER NEVER MEETS THE GATEWAY'S SHAPES. Registry UUIDs,
 * vendor groupings, the `viewerRole` an institution administrator gets on courses that are not
 * theirs — none of that is a screen's business. What crosses this boundary is a course, its
 * assistants, and whether a session may start.
 *
 * ⚠ AND NO CREDENTIAL IS AN EMPTY CATALOGUE, NOT AN ERROR. The renderer asks for this on every
 * session screen, including before the student has signed in; an error there would surface as a
 * failed request on a screen whose own empty state already says the right thing.
 */
import {
  failureOf,
  fetchConversationShares,
  fetchConversationVisibility,
  fetchCourseMembers,
  fetchStudentAssignment,
  fetchStudentAssignments,
  scopedRequest,
  shareConversation,
  turnInAssignment,
  unshareConversation,
  type ConversationVisibility,
  type GatewayRequest,
  JolliApiError,
  type StudentAssignment,
} from "@opencode-ai/core/jolli/api"
import {
  projectAssignment,
  taskSessionIDs,
  todoAssignments,
  type LocalSession,
  type StudentCourse,
} from "@opencode-ai/core/jolli/assignment"
import { JolliAssignmentCache } from "@opencode-ai/core/jolli/assignment-cache"
import { isGatewayId } from "@opencode-ai/core/jolli/binding"
import {
  bindingOrg,
  groupChatWebUrl,
  orgScopedId,
  parseGroupChatID,
  parseOrgScopedId,
  sameOrg,
} from "@opencode-ai/core/jolli/org-scoped-id"
import { loadCatalog } from "@opencode-ai/core/jolli/cache"
import { JolliClosedAssistants } from "@opencode-ai/core/jolli/closed-assistants"
import { projectCatalog, today } from "@opencode-ai/core/jolli/catalog"
import { viewerFromToken } from "@opencode-ai/core/jolli/identity"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { JolliToolActivity } from "@opencode-ai/core/jolli/tool-activity"
import { classSizeOf, projectMembers, projectReaders, refusalOf, WRITABLE_ACCESS } from "@opencode-ai/core/jolli/share"
import { Jolli } from "@opencode-ai/schema/jolli"
import { Effect, Layer, Schema } from "effect"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { FetchHttpClient } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { RootHttpApi } from "../api"

/**
 * ⚠ EVERY EMPTY ANSWER HERE IS `unreachable`, NOT `ok` WITH NOTHING IN IT. Each branch below is a
 * question we never got to ask — no credential, no tenant, an origin we refuse to send a token to,
 * a gateway that did not answer. Only a catalogue the gateway actually returned is `ok`, and only
 * then does an empty `courses` mean "you are enrolled in nothing". See `Jolli.CatalogStatus`.
 */
const UNREACHABLE = { status: "unreachable" as const, courses: [], assistants: [], modelTiers: {} }

/**
 * A share answer with nothing in it. Same rule as {@link UNREACHABLE}: every status but `ok` is a
 * question that got no usable answer, so the renderer keeps what it already had rather than
 * reading these empty arrays as "nobody can read this".
 */
const shareAnswer = (status: Jolli.ShareStatus): Jolli.SessionShare => ({
  status,
  courseId: null,
  courseCode: null,
  readers: [],
  members: [],
  classSize: 0,
  roster: "unavailable",
})

/** The assignment answer for a question we never got to ask. */
const UNREACHABLE_ASSIGNMENT = { status: "unreachable" as const }

export const jolliHandlers = HttpApiBuilder.group(RootHttpApi, "jolli", (handlers) =>
  Effect.gen(function* () {
    const session = yield* JolliSession.Service
    const toolActivity = yield* JolliToolActivity.Service
    const groupCache = session.chatCache
    configureGroupChats(session, groupCache)
    const sessions = yield* Session.Service

    /** A root route: the org is the course id's own, and no course id is the home org. */
    const toolActivityNotice = Effect.fn("JolliHttpApi.toolActivityNotice")(function* (ctx: {
      query: { courseId?: string }
    }) {
      return yield* toolActivity.notice(orgOfCourse(ctx.query.courseId))
    })
    const toolActivityNoticeAcknowledge = Effect.fn("JolliHttpApi.toolActivityNoticeAcknowledge")(function* (ctx: {
      payload: { courseId?: string; version: number; signIn: string }
    }) {
      yield* toolActivity.acknowledge(orgOfCourse(ctx.payload.courseId), ctx.payload.version, ctx.payload.signIn)
    })

    const course = Effect.fn("JolliHttpApi.course")(function* (ctx: { query: { fresh?: boolean } }) {
      /**
       * WHO IS SIGNED IN, DECIDED BEFORE WE ASK WHETHER THE GATEWAY IS REACHABLE.
       *
       * ⚠ THAT ORDER IS THE POINT, NOT AN ACCIDENT OF WHERE THE LINE FITS. Identity is derivable
       * from the stored token alone, so gating it behind the reachability guard below would blank a
       * student's own name because their Wi-Fi dropped — or, worse, because their credential has no
       * `base_url` and `request()` therefore answers nothing while holding a perfectly good token.
       *
       * ⚠ THE POLLED READ, NOT THE REFRESHING ONE, AND THAT IS THE SAME ARGUMENT AGAIN. `current()`
       * never touches the network, so a name on screen cannot depend on a refresh round trip; the
       * gateway call below is the only thing entitled to need a fresh token.
       *
       * ⚠ SPREAD INTO EVERY RETURN, NEVER MUTATED INTO `UNREACHABLE`. That constant is shared by
       * all three branches; writing to it would leak one request's viewer into the next one's answer.
       */
      const credential = yield* session.current()
      const viewer = credential ? viewerFromToken(credential.access_token) : undefined
      /**
       * ⚠ THE ROW'S OWN COLUMNS, NOT THE TOKEN'S CLAIMS, AND NOT `cache_key`. See
       * `Jolli.Catalog.account`: the subject is what the credential row is keyed by and is the only
       * thing here that survives a sign-out and names the same student on the way back in. The
       * address is the fallback for a backend that reports no subject; when there is neither, the
       * field is omitted and the client is told, in the only way this protocol can, that it cannot
       * tell one account from another.
       */
      const account = credential?.subject ?? credential?.email ?? undefined
      const identity = { ...(viewer ? { viewer } : {}), ...(account ? { account } : {}) }

      /**
       * ⚠ THE REFRESHING READ, NOT THE POLLED ONE. This is a real gateway call, so it needs a token
       * that will still be valid when it lands — unlike `connected`, which is polled and must never
       * touch the network. Signed out, unreachable and rate-limited all answer the same way here:
       * a question we never got to ask.
       */
      const request = yield* session.request().pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!request) return { ...UNREACHABLE, ...identity }

      const loaded = yield* loadCatalog(request, ctx.query.fresh ? { fresh: true } : undefined)
      /**
       * ⚠ A 401 IS NOT AN OUTAGE, AND THIS IS THE STUDENT WHO NEVER SENDS A MESSAGE. The model
       * path reaches `refused` on its own, but somebody who only opens the app would otherwise
       * sit in front of a course list they cannot use until their token expired — up to three days
       * of being told nothing is reachable while the real answer is that the sign-in ended.
       * Renewing settles it either way: a live credential comes back with a working token on the
       * next poll, a finished one is deleted here and the app asks them to sign in.
       *
       * ⚠ BEFORE THE `ok` CHECK, NOT INSIDE THE FAILURE BRANCH, AND THAT IS THE WHOLE FIX. A
       * refusal that has a snapshot behind it is answered `ok` with `error` set (`cache.ts` serves
       * what it has rather than failing), so a check that only ran on `unreachable` renewed for the
       * student with an empty cache and never for the one who had been using the product — whose
       * screen looked entirely normal while the credential behind it was dead.
       *
       * The answer is not consulted and the failure is swallowed on purpose. This request is
       * already decided — either the snapshot serves it or nothing does — and neither outcome
       * changes what it returns.
       */
      if (loaded.error?.status === 401) {
        yield* session.refused(request.token).pipe(Effect.catch(() => Effect.void))
      }
      if (loaded.kind !== "ok") {
        yield* Effect.logDebug("Jolli: catalogue unavailable, answering empty", { error: loaded.error })
        return { ...UNREACHABLE, ...identity }
      }
      /**
       * ⚠ `today` IS READ PER REQUEST, NOT PER CACHE WRITE. A course's `entryState` depends on the
       * date as much as on its own fields, so a snapshot cached last night must not be allowed to
       * assert this morning that a course is still running.
       *
       * ⚠ AN ASSISTANT A CHAT WAS REFUSED AS CLOSED IS SERVED CLOSED — see `closed-assistants.ts`.
       */
      return { ...JolliClosedAssistants.apply(projectCatalog(loaded.snapshot, today())), ...identity }
    })

    /**
     * THE GATEWAY TO ASK, OR NOTHING WHEN WE CANNOT. Same refreshing read `course` makes, for the
     * same reason: these are real gateway calls.
     */
    const gateway = () => session.request().pipe(Effect.catch(() => Effect.succeed(undefined)))

    /**
     * THE GATEWAY TO ASK ABOUT ONE SESSION: in the org its course names, where its conversation lives.
     * A session this machine does not hold, or one bound to no org, is asked about without a scope.
     *
     * ⚠ A SESSION THAT IS HERE BUT CANNOT BE READ IS UNREACHABLE, NOT UNSCOPED. Its org is unknown;
     * sent to the home org, a scoped conversation's read answers "not found" and a share write is
     * refused — a final answer for what was a passing failure. Undefined answers "unreachable",
     * which the panel offers to retry.
     */
    const gatewayFor = Effect.fn("JolliHttpApi.gatewayFor")(function* (sessionID: string) {
      const request = yield* gateway()
      if (!request) return undefined
      // ⚠ Checked first: `sessions.get` would throw an id that is not a session id as a defect.
      if (!Schema.is(SessionID)(sessionID)) return request
      const read = yield* sessions.get(sessionID).pipe(
        Effect.map((info) => ({ info })),
        // Not held on this machine: there is no binding here to name an org.
        Effect.catch(() => Effect.succeed({ info: undefined })),
        Effect.catchCause((cause) =>
          Effect.logWarning("Jolli: could not read the session for its org", {
            sessionID,
            cause: String(cause),
          }).pipe(Effect.as(undefined)),
        ),
      )
      if (!read) return undefined
      return scopedRequest(request, bindingOrg(read.info))
    })

    /**
     * ONE FAILED GATEWAY CALL, AS AN ANSWER.
     *
     * ⚠ 404 IS `unsynced`, NOT AN OUTAGE. jolliedu answers "not yours" and "not there" alike, and
     * for a session this student owns it means the first message has not reached the gateway yet.
     *
     * ⚠ A 401 RENEWS THE CREDENTIAL, as the catalogue route does — the swallowing is the same
     * decision for the same reason: this answer is already decided either way.
     */
    const failed = Effect.fn("JolliHttpApi.shareFailed")(function* (error: JolliApiError, token: string) {
      if (error.status === 401) yield* session.refused(token).pipe(Effect.catch(() => Effect.void))
      if (error.status === 404) return shareAnswer("unsynced")
      if (error.status === 400) return { ...shareAnswer("refused"), refusal: refusalOf(error.code) }
      /**
       * ⚠ A GATEWAY THAT ANSWERED IS LOGGED LOUDER THAN ONE THAT DID NOT. Both reach the student as
       * `unreachable`, so the status in this line is the only place a 403 or a 5xx can be told apart
       * from a dropped connection.
       */
      yield* error.status === undefined
        ? Effect.logDebug("Jolli: share call failed", { error })
        : Effect.logWarning("Jolli: share call refused", { status: error.status, code: error.code })
      return shareAnswer("unreachable")
    })

    /**
     * The answer to a share read or write made with `request`.
     *
     * ⚠ IT TAKES THE REQUEST, NOT ITS ORG. The gateway's course id is the org's the read ran in, and
     * is named so; handing over the request itself leaves no second org a route could pass instead.
     */
    const answered =
      (request: GatewayRequest) =>
      (
        visibility: ConversationVisibility,
        roster?: { members: Jolli.ShareMember[]; classSize: number },
      ): Jolli.SessionShare => ({
        status: "ok",
        courseId: visibility.courseId === null ? null : orgScopedId(request.scope, visibility.courseId),
        courseCode: visibility.courseCode,
        readers: projectReaders(visibility),
        members: roster?.members ?? [],
        classSize: roster?.classSize ?? 0,
        roster: roster ? "ok" : "unavailable",
      })

    const share = Effect.fn("JolliHttpApi.share")(function* (ctx: { params: { sessionID: string } }) {
      const request = yield* gatewayFor(ctx.params.sessionID)
      if (!request) return shareAnswer("unreachable")
      const credential = yield* session.current()
      const viewer = credential ? viewerFromToken(credential.access_token) : undefined
      return yield* fetchConversationVisibility(request, ctx.params.sessionID).pipe(
        Effect.flatMap((visibility) => {
          if (visibility.courseId === null) return Effect.succeed(answered(request)(visibility))
          /**
           * ⚠ THE ROSTER IS READ IN THE SESSION'S ORG, the conversation's own: the course id it answered
           * with is that org's.
           *
           * ⚠ AN UNREADABLE ROSTER EMPTIES THE PICKER, NOT THE PANEL. jolliedu's rule: the grants
           * already made are the half of this panel that matters most, and they came with the
           * conversation read that just succeeded.
           */
          return fetchCourseMembers(request, visibility.courseId).pipe(
            Effect.map((roster) =>
              answered(request)(visibility, {
                members: projectMembers(roster, viewer?.email),
                classSize: classSizeOf(roster),
              }),
            ),
            // Logged, not surfaced: the panel says the roster is unavailable, and this says why.
            Effect.catch((error) =>
              Effect.logWarning("Jolli: course roster unavailable", {
                courseId: visibility.courseId,
                status: error.status,
              }).pipe(Effect.as(answered(request)(visibility))),
            ),
          )
        }),
        Effect.catch((error) => failed(error, request.token)),
      )
    })

    /**
     * THE READERS ALONE — the header's share button, asked for every session it shows.
     *
     * ⚠ NO ROSTER AND NO TIMELINE. The button only says whether anybody else can read the session,
     * so this answers the way a write does and leaves `members` to the panel's full read.
     */
    const shareReaders = Effect.fn("JolliHttpApi.shareReaders")(function* (ctx: { params: { sessionID: string } }) {
      const request = yield* gatewayFor(ctx.params.sessionID)
      if (!request) return shareAnswer("unreachable")
      return yield* fetchConversationShares(request, ctx.params.sessionID).pipe(
        Effect.map(answered(request)),
        Effect.catch((error) => failed(error, request.token)),
      )
    })

    const shareAdd = Effect.fn("JolliHttpApi.shareAdd")(function* (ctx: {
      params: { sessionID: string }
      payload: { subject: Jolli.ShareSubject }
    }) {
      // The schema admits any integer; the path route (`subjectOf`) admits only a real user id.
      if (ctx.payload.subject !== Jolli.EVERYONE && ctx.payload.subject <= 0)
        return { ...shareAnswer("refused"), refusal: "unknown" as const }
      const request = yield* gatewayFor(ctx.params.sessionID)
      if (!request) return shareAnswer("unreachable")
      return yield* shareConversation(request, ctx.params.sessionID, ctx.payload.subject, WRITABLE_ACCESS).pipe(
        Effect.map(answered(request)),
        Effect.catch((error) => failed(error, request.token)),
      )
    })

    const shareRemove = Effect.fn("JolliHttpApi.shareRemove")(function* (ctx: {
      params: { sessionID: string; subject: string }
    }) {
      const subject = subjectOf(ctx.params.subject)
      if (subject === undefined) return { ...shareAnswer("refused"), refusal: "unknown" as const }
      const request = yield* gatewayFor(ctx.params.sessionID)
      if (!request) return shareAnswer("unreachable")
      return yield* unshareConversation(request, ctx.params.sessionID, subject).pipe(
        Effect.map(answered(request)),
        Effect.catch((error) => failed(error, request.token)),
      )
    })

    /**
     * THE COURSES WHOSE ASSIGNMENTS JOLLI CODE LISTS: THE STUDENT'S OWN, AND OPEN.
     *
     * ⚠ FROM THE CATALOGUE, WHICH ALREADY HOLDS ONLY THE COURSES THAT USE JOLLI CODE. A course the
     * student only has sight of as staff has no assignment of theirs to do; one not open yet, ended or
     * archived has none that takes work.
     */
    const studentCourses = Effect.fn("JolliHttpApi.studentCourses")(function* (request: GatewayRequest) {
      const loaded = yield* loadCatalog(request)
      if (loaded.kind !== "ok") return undefined
      return projectCatalog(loaded.snapshot, today())
        .courses.filter((course) => !course.isStaff && course.entryState === "open")
        .map((course): StudentCourse => ({ id: course.id, code: course.code }))
    })

    /**
     * ONE FAILED ASSIGNMENT CALL, AS AN ANSWER.
     *
     * ⚠ A STATUS IS A REFUSAL, WORDED BY THE GATEWAY. Its sentence says what happened and what to do;
     * a 404 without one is an assignment that is not the student's to see, which the gateway does not
     * tell apart from one that is gone.
     */
    const assignmentFailed = Effect.fn("JolliHttpApi.assignmentFailed")(function* (
      error: JolliApiError,
      token: string,
    ) {
      if (error.status === 401) yield* session.refused(token).pipe(Effect.catch(() => Effect.void))
      if (failureOf(error) !== "refused") {
        yield* Effect.logDebug("Jolli: assignment call failed", { status: error.status, cause: error.cause })
        return UNREACHABLE_ASSIGNMENT
      }
      yield* Effect.logInfo("Jolli: assignment call refused", { status: error.status, code: error.code })
      return {
        status: "refused" as const,
        message:
          error.explanation ??
          (error.status === 404 ? "This assignment isn't available to you." : "Jolli couldn't do that. Try again."),
      }
    })

    /**
     * THE TASK SESSIONS THAT ARE ON THIS MACHINE, BY ID.
     *
     * ⚠ AN ARCHIVED ONE IS NOT HERE. The student put it away; reopening it to continue a task would
     * bring back what they chose to hide, so the task offers to start again instead.
     */
    const localSessions = Effect.fn("JolliHttpApi.localSessions")(function* (ids: ReadonlyArray<string>) {
      const found = yield* Effect.forEach(
        // ⚠ The gateway's ids are not checked as session ids. One that is not can be no session here, and
        // `SessionID.make` would throw it as a defect, past the catch below.
        ids.filter(Schema.is(SessionID)),
        (id) =>
          sessions.get(id).pipe(
            Effect.map((info) =>
              info.time.archived === undefined
                ? [[id, { directory: info.directory, updated: info.time.updated }] as const]
                : [],
            ),
            Effect.catchCause(() => Effect.succeed([])),
          ),
        { concurrency: 8 },
      )
      return new Map<string, LocalSession>(found.flat())
    })

    const answerFor = Effect.fn("JolliHttpApi.answerFor")(function* (
      course: StudentCourse,
      assignment: StudentAssignment,
      request: GatewayRequest,
    ) {
      // At group work, each member's sessions are their own: only the signed-in member's count here. Read only then,
      // since naming the viewer may cost a profile read.
      const viewerId = assignment.group
        ? yield* Effect.promise(async () => assignmentViewer(request, await credentialSubject().catch(() => undefined)))
        : undefined
      const locals = yield* localSessions(taskSessionIDs(assignment, viewerId))
      return {
        status: "ok" as const,
        assignment: projectAssignment(course, assignment, locals, Date.now(), viewerId, request.origin),
      }
    })

    /** The course an assignment is in, as the catalogue names it; one it does not hold goes unnamed. */
    const courseOf = Effect.fn("JolliHttpApi.courseOf")(function* (request: GatewayRequest, courseId: string) {
      const courses = yield* studentCourses(request)
      return courses?.find((course) => course.id === courseId) ?? { id: courseId, code: "" }
    })

    const assignments = Effect.fn("JolliHttpApi.assignments")(function* (ctx: { query: { fresh?: boolean } }) {
      const request = yield* gateway()
      if (!request) return { status: "unreachable" as const, assignments: [] }
      const kept = ctx.query.fresh ? undefined : JolliAssignmentCache.list(request.identity, Date.now())
      if (kept) return { status: "ok" as const, assignments: kept }
      const courses = yield* studentCourses(request)
      if (!courses) return { status: "unreachable" as const, assignments: [] }
      const read = yield* Effect.forEach(
        courses,
        (course) => {
          const parsed = parseOrgScopedId(course.id)
          // A course id that does not parse is one whose assignments cannot be asked for, like one that failed.
          if (!parsed)
            return Effect.logWarning("Jolli: a course's id does not name a course", { courseId: course.id }).pipe(
              Effect.as(undefined),
            )
          return fetchStudentAssignments(scopedRequest(request, parsed.org), parsed.id).pipe(
            Effect.map((list) => ({ course, list })),
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (error.status === 401) yield* session.refused(request.token).pipe(Effect.catch(() => Effect.void))
                yield* Effect.logWarning("Jolli: a course's assignments could not be read", {
                  courseId: course.id,
                  status: error.status,
                })
                return undefined
              }),
            ),
          )
        },
        { concurrency: 4 },
      )
      const lists = read.filter((item) => item !== undefined)
      if (courses.length > 0 && lists.length === 0) return { status: "unreachable" as const, assignments: [] }
      const todo = todoAssignments(lists, Date.now())
      /**
       * ⚠ A LIST WITH A COURSE MISSING IS SERVED, NOT KEPT. What could be read is still the student's to
       * do; keeping it would hide the missing course's assignments for a minute after it answers again.
       */
      if (lists.length === courses.length) JolliAssignmentCache.putList(request.identity, todo, Date.now())
      return { status: "ok" as const, assignments: todo }
    })

    /**
     * WHAT AN ASSIGNMENT ROUTE ADDRESSES: the course's numeric id, a request made in its org, and the
     * course as the catalogue shows it — or undefined when the ids name nothing or nobody is signed in.
     *
     * ⚠ THE COURSE IS AN ORG-SCOPED ID, AND IT IS NOT DECODED AGAIN. The router has already
     * percent-decoded the segment, so an encoded `:` arrives as `:`; decoding twice would turn a
     * literal `%25` into something the client never sent.
     */
    const assignmentTarget = Effect.fn("JolliHttpApi.assignmentTarget")(function* (params: {
      courseId: string
      assignmentId: string
    }) {
      const parsed = parseOrgScopedId(params.courseId)
      if (!parsed || !isGatewayId(params.assignmentId)) return undefined
      const signedIn = yield* gateway()
      if (!signedIn) return undefined
      // The catalogue is the signed-in account's own, read without a scope.
      const course = yield* courseOf(signedIn, params.courseId)
      return { courseId: parsed.id, request: scopedRequest(signedIn, parsed.org), course }
    })

    const assignment = Effect.fn("JolliHttpApi.assignment")(function* (ctx: {
      params: { courseId: string; assignmentId: string }
      query: { fresh?: boolean }
    }) {
      const target = yield* assignmentTarget(ctx.params)
      if (!target) return UNREACHABLE_ASSIGNMENT
      const { request, course } = target
      const kept = ctx.query.fresh
        ? undefined
        : JolliAssignmentCache.assignment(request.identity, ctx.params.courseId, ctx.params.assignmentId, Date.now())
      if (kept) return yield* answerFor(course, kept, request)
      return yield* fetchStudentAssignment(request, target.courseId, Number(ctx.params.assignmentId)).pipe(
        Effect.tap((read) =>
          Effect.sync(() => JolliAssignmentCache.keep(request.identity, ctx.params.courseId, read, Date.now())),
        ),
        Effect.flatMap((read) => answerFor(course, read, request)),
        Effect.catch((error) => assignmentFailed(error, request.token)),
      )
    })

    const turnIn = Effect.fn("JolliHttpApi.turnIn")(function* (ctx: {
      params: { courseId: string; assignmentId: string }
      payload: {
        readonly handIn: readonly Jolli.AssignmentTurnInTask[]
        readonly expectedGroup?: Jolli.AssignmentExpectedGroup
      } | void
    }) {
      const target = yield* assignmentTarget(ctx.params)
      if (!target) return UNREACHABLE_ASSIGNMENT
      const { request, course } = target
      return yield* turnInAssignment(request, {
        courseId: target.courseId,
        assignmentId: Number(ctx.params.assignmentId),
        // ⚠ AS THE STUDENT WAS SHOWN THEM, NEVER READ AGAIN HERE: a chat handed in since would go in unseen.
        handIn: ctx.payload?.handIn,
        expectedGroup: ctx.payload?.expectedGroup,
      }).pipe(
        Effect.tap((read) =>
          Effect.sync(() =>
            // A group member's word that they're ready may leave the work not turned in: it stays on the list.
            read.progress.turnedInAt === null
              ? JolliAssignmentCache.keep(request.identity, ctx.params.courseId, read, Date.now())
              : JolliAssignmentCache.turnedIn(request.identity, ctx.params.courseId, read, Date.now()),
          ),
        ),
        Effect.flatMap((read) => answerFor(course, read, request)),
        /**
         * ⚠ A TURN-IN THAT FAILED WITHOUT A REFUSAL MAY HAVE LANDED, as the hand-in tools' writes may: the
         * kept copies go, so the student's retry reads what the gateway now has rather than offering a
         * turn-in it would refuse as already done.
         */
        Effect.tapError((error) =>
          failureOf(error) === "failed"
            ? Effect.sync(() =>
                JolliAssignmentCache.forget(request.identity, ctx.params.courseId, ctx.params.assignmentId),
              )
            : Effect.void,
        ),
        Effect.catch((error) => assignmentFailed(error, request.token)),
      )
    })

    /**
     * One refresh and retry on a 401, with the home org known before the chat is addressed. `identity` pins a
     * call to the credential an earlier call of the same operation used (see `withGroupChatAuth`).
     */
    const groupAuth = <A>(run: (request: GatewayRequest) => Promise<A>, identity?: string) =>
      withGroupChatAuth(async (request) => {
        await knownGroupHome(request)
        return run(request)
      }, identity)
    /**
     * Every group chat answer goes through here: one refresh and retry on a 401 (`groupAuth`), then
     * `groupChatFailure` decides what a failure means. Any route answers `revoked` on a 404 labelled
     * `conversation_access_revoked`; `opened`, the chat's own open read, also on its plain 403/404 (see
     * `accessRevoked`). `offline` answers when the credential cannot be refreshed for an outage.
     * `renews` marks a `run` that already refreshes and retries on a 401 itself: wrapping it again
     * would repeat the request up to four times for one expired token.
     */
    const groupCall = (
      run: (request: GatewayRequest) => Promise<Jolli.GroupChatAnswer>,
      options: { offline?: () => Promise<Jolli.GroupChatAnswer>; opened?: Jolli.GroupChatID; renews?: boolean } = {},
    ) =>
      Effect.tryPromise({
        // The offline answer replaces a failure only after the single retry is spent, and whatever it
        // throws maps through `groupChatFailure` below.
        try: () =>
          (options.renews
            ? currentGroupChatRequest().then(async (request) => {
                await knownGroupHome(request)
                return run(request)
              })
            : groupAuth(run)
          ).catch((error: unknown) => {
            if (options.offline && offlineCredentialFailure(error)) return options.offline()
            throw error
          }),
        catch: (error) => groupChatFailure(error, options.opened),
      }).pipe(Effect.catch((answer) => Effect.succeed(answer)))

    /** The offline copy is a convenience: failing to keep it never fails the live answer. */
    const cacheFailure = (cause: unknown) =>
      Effect.runPromise(Effect.logWarning("Jolli: the group chat offline copy could not be updated", { cause }))
    const credentialSubject = async () => (await Effect.runPromise(session.current()))?.subject

    /**
     * Whose chats a list or open answer read with the credential `identity` keys holds, read once the answer is in.
     * A key outlives a renewed token and a sign-in over the same person, and nothing else (`JolliStore.persist`),
     * so the active credential still holding it is the one the answer was read with. Undefined when it no longer
     * does: the credential went away or was replaced while the read was out, and the reset that follows says so.
     */
    const ownerOf = async (identity: string) => {
      const row = await Effect.runPromise(session.current())
      return row?.cache_key === identity ? { owner: groupChatOwner(row) } : {}
    }
    const cachedGroups = async (
      courses: readonly Jolli.Course[],
      courseId?: string,
      identity?: string,
    ): Promise<Jolli.GroupChatAnswer> => {
      const account = identity ?? (await Effect.runPromise(session.current()))?.cache_key
      if (!account || !groupCache) return { status: "unreachable" }
      const entries = await groupCache.list(account)
      return {
        status: "ok",
        ...(await ownerOf(account)),
        source: "cache",
        complete: false,
        enabledCourseIds: [],
        chats: entries
          .filter((entry) => !courseId || entry.chat.courseId === courseId)
          .map((entry) => ({
            id: entry.chat.id,
            title: entry.chat.title,
            courseId: entry.chat.courseId,
            courseCode: courses.find((course) => course.id === entry.chat.courseId)?.code ?? "",
            updatedAt: entry.chat.messages.at(-1)?.timestamp ?? new Date(entry.validatedAt).toISOString(),
            participantCount: entry.chat.group.participants.length,
            unreadCount: 0,
            processing: false,
            ownership: entry.chat.access === "reader" ? "shared" : "owned",
          })),
      }
    }
    const cachedGroup = async (id: Jolli.GroupChatID): Promise<Jolli.GroupChatAnswer> => {
      const account = (await Effect.runPromise(session.current()))?.cache_key
      const cached = account ? await groupCache?.get(account, id) : undefined
      if (!account || !cached) return { status: "unreachable" }
      return { status: "ok", ...cached, source: "cache", ...(await ownerOf(account)) }
    }
    const groupChats = Effect.fn("JolliHttpApi.groupChats")(function* (ctx: { query: { courseId?: string } }) {
      const catalog = yield* course({ query: {} })
      // A catalogue that could not be read is not an empty one: rows keep the course they name, and
      // the list is incomplete, so it purges nothing.
      const courses = catalog.status === "ok" ? catalog.courses : undefined
      return yield* groupCall(
        (request) =>
          Effect.runPromise(listChats(request, courses, ctx.query.courseId)).then(
            async (result) => {
              await groupCache
                ?.reconcile(
                  request.identity,
                  result.chats.map((chat) => chat.id),
                  result.complete,
                  ctx.query.courseId,
                )
                .catch(cacheFailure)
              return { status: "ok" as const, ...result, ...(await ownerOf(request.identity)) }
            },
            // Here rather than in the error channel: the offline copy belongs to `request.identity`, the
            // account this attempt used, which exists only inside the authorized call.
            (error: unknown) => {
              if (error instanceof JolliApiError && canReadOffline(error.status))
                return cachedGroups(catalog.courses, ctx.query.courseId, request.identity)
              throw error
            },
          ),
        { offline: () => cachedGroups(catalog.courses, ctx.query.courseId) },
      )
    })
    /**
     * One open read of a chat, or undefined when access to it moved while the read was out. It reads the
     * whole chat because the page shows all of it; a read of the same chat under way for the same offline
     * version is shared (see `readChatOpen`).
     */
    const openOnce = async (request: GatewayRequest, id: Jolli.GroupChatID) => {
      const version = groupCache?.version(request.identity, id) ?? 0
      const subject = await credentialSubject()
      return Effect.runPromise(openChat(request, id, subject, version)).then(
        async (chat): Promise<Jolli.GroupChatAnswer | undefined> => {
          // Read while the home org was unknown, a home course is named in its scoped form, which the
          // list and the course filters do not use; such a read is shown but not kept offline. Judged by
          // the course id the read produced, since the home may have been learned while it was out.
          const home = await knownGroupHome(request)
          const scopedHomeCourse =
            home === undefined ||
            (sameOrg(parseGroupChatID(chat.id).scope, home) && parseOrgScopedId(chat.courseId)?.org !== undefined)
          // Nor is a read whose viewer lookup failed: offline it would tell none of the reader's own messages
          // apart, and lose the owner's actions with them. The copy already kept stays as it was.
          if (!scopedHomeCourse && chat.viewerId !== null)
            await groupCache?.put(request.identity, chat, version).catch(cacheFailure)
          // Access changed while this read was out (revoked, membership, another sign-in).
          if (version !== (groupCache?.version(request.identity, id) ?? 0)) return undefined
          groupChatAccess(chat.id, chat.access)
          return { status: "ok", chat, source: "server", ...(await ownerOf(request.identity)) }
        },
        // Here rather than in the error channel: the purge and the offline read use this attempt's
        // `request.identity`, the same account the open read was made for.
        async (cause: unknown): Promise<Jolli.GroupChatAnswer> => {
          if (groupChatFailure(cause, id).status === "revoked")
            await groupCache?.remove(request.identity, id).catch(cacheFailure)
          const cached =
            cause instanceof JolliApiError && canReadOffline(cause.status)
              ? await groupCache?.get(request.identity, id).catch(() => undefined)
              : undefined
          if (cached) return { status: "ok", ...cached, source: "cache", ...(await ownerOf(request.identity)) }
          throw cause
        },
      )
    }
    /**
     * ⚠ A READ THAT ACCESS MOVED UNDER IS READ ONCE MORE, NOT ANSWERED UNREACHABLE. The usual cause is a
     * membership change, which the next read answers for. The second read goes out only for the account the
     * first one read as; another account's sign-in answers `account_changed`. Only a read that moves again
     * answers `unreachable`.
     */
    const groupChat = (id: Jolli.GroupChatID) =>
      groupCall(
        async (request) => {
          const first = await openOnce(request, id)
          if (first) return first
          const fresh = await groupChatRequestAs(request.identity)
          await knownGroupHome(fresh)
          return (await openOnce(fresh, id)) ?? { status: "unreachable" }
        },
        { offline: () => cachedGroup(id), opened: id },
      )

    const resource = (run: (request: GatewayRequest) => Promise<unknown>) =>
      groupCall(async (request) => ({
        status: "ok",
        resource: Schema.decodeUnknownSync(Schema.Json)(await run(request)),
      }))
    /** A route that answers with the upstream response itself, or a JSON error with its status. */
    const respond = (run: (signal: AbortSignal) => Promise<Response>) =>
      Effect.tryPromise({ try: run, catch: (error) => error }).pipe(
        Effect.map(HttpServerResponse.fromWeb),
        Effect.catch((error) => {
          const answer = groupChatFailure(error)
          const status =
            answer.status === "signed-out"
              ? 401
              : error instanceof JolliApiError && error.status !== undefined
                ? error.status
                : 502
          return Effect.succeed(
            HttpServerResponse.jsonUnsafe(
              { error: "Group chat request failed", ...(answer.code ? { code: answer.code } : {}) },
              { status },
            ),
          )
        }),
      )
    /** The same single refresh and retry on a 401 that every answer from `groupCall` gets. */
    const authorized = (run: (request: GatewayRequest, signal: AbortSignal) => Promise<Response>) =>
      respond((signal) => groupAuth((request) => run(request, signal)))
    const rawVoice = (
      ctx: {
        request: HttpServerRequest.HttpServerRequest
        query: { chatID: Jolli.GroupChatID }
        params?: { requestId: string }
      },
      operation: "transcription" | "poll" | "read-aloud" | "release",
    ) =>
      Effect.gen(function* () {
        const web = yield* HttpServerRequest.toWeb(ctx.request)
        return yield* respond(async () => {
          // Cloned before the first send, because a body cannot be copied once it has gone out, which is
          // when a 401 arrives. For a recording the copy holds at most one upload (two minutes of 16 kHz
          // mono WAV, about 3.8 MB, see `voice-wav.ts`) until this request ends; the rest carry no body
          // or a small JSON one.
          const retry = web.clone()
          const request = await currentGroupChatRequest()
          await knownGroupHome(request)
          const response = await voiceRequest(request, ctx.query.chatID, web, operation, ctx.params?.requestId)
          if (response.status !== 401) return response
          await response.body?.cancel()
          await Effect.runPromise(session.refused(request.token))
          // Replayed only as the person whose recording or request this is (see `withGroupChatAuth`).
          return voiceRequest(
            await groupChatRequestAs(request.identity),
            ctx.query.chatID,
            retry,
            operation,
            ctx.params?.requestId,
          )
        })
      }).pipe(
        Effect.catch(() =>
          Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "Invalid voice request" }, { status: 400 })),
        ),
      )
    const groupAction = (id: Jolli.GroupChatID, action: Jolli.GroupChatAction) =>
      groupCall(async (request) => {
        await Effect.runPromise(performAction(request, id, action))
        return { status: "ok" }
      })
    return (
      handlers
        .handle("groupChatCancel", (ctx) => groupAction(ctx.params.chatID, { type: "cancel" }))
        .handle("groupChatRename", (ctx) => groupAction(ctx.params.chatID, { type: "rename", ...ctx.payload }))
        .handle("groupChatAddPeople", (ctx) => groupAction(ctx.params.chatID, { type: "add", ...ctx.payload }))
        .handle("groupChatRemovePerson", (ctx) =>
          groupAction(ctx.params.chatID, { type: "remove", userId: ctx.params.userId }),
        )
        .handle("groupChatRead", (ctx) => groupAction(ctx.params.chatID, { type: "read", ...ctx.payload }))
        .handle("groupChatTarget", (ctx) => groupAction(ctx.params.chatID, { type: "target", ...(ctx.payload ?? {}) }))
        .handle("groupChatFeatures", (ctx) => resource((request) => chatFeatures(request, ctx.params.chatID)))
        .handle("reference", (ctx) => resource((request) => readJolliReference(request, ctx.payload)))
        .handle("groupChatMaterials", (ctx) => resource((request) => chatMaterials(request, ctx.params.courseId)))
        // Reads the whole chat for its participants and course (see `chatShares`).
        .handle("groupChatShare", (ctx) =>
          resource(async (request) => chatShares(request, ctx.params.chatID, await credentialSubject())),
        )
        .handle("groupChatShareAdd", (ctx) =>
          resource((request) => changeChatShare(request, ctx.params.chatID, ctx.payload.subject, false)),
        )
        .handle("groupChatShareRemove", (ctx) => {
          const subject = subjectOf(ctx.params.subject)
          if (subject === undefined) return Effect.succeed({ status: "refused" as const, httpStatus: 400 })
          return resource((request) => changeChatShare(request, ctx.params.chatID, subject, true))
        })
        .handle("groupChatShareGroupRemove", (ctx) =>
          resource((request) => changeChatShare(request, ctx.params.chatID, { groupId: ctx.params.groupId }, true)),
        )
        .handle("groupChatAttachmentStatus", (ctx) =>
          resource((request) => chatAttachmentStatus(request, ctx.params.chatID, ctx.params.attachmentId)),
        )
        .handleRaw("groupChatAttachment", (ctx) =>
          Effect.gen(function* () {
            const web = yield* HttpServerRequest.toWeb(ctx.request)
            // Each gateway call retries on its own: the body is read once, so the upload as a whole cannot be
            // replayed. Every call after the first goes out as the account the first one used: a ticket one
            // person asked for is never registered by another.
            let identity: string | undefined
            const pinned = <A>(run: (request: GatewayRequest) => Promise<A>) =>
              groupAuth((request) => {
                identity ??= request.identity
                return run(request)
              }, identity)
            return yield* respond(async () => Response.json(await uploadChatAttachment(pinned, ctx.params.chatID, web)))
          }).pipe(
            Effect.catch(() =>
              Effect.succeed(HttpServerResponse.jsonUnsafe({ error: "Invalid attachment request" }, { status: 400 })),
            ),
          ),
        )
        .handleRaw("groupChatDownload", (ctx) =>
          authorized((request, signal) =>
            downloadChatAttachment(request, ctx.params.chatID, ctx.params.attachmentId, ctx.query.filename, signal),
          ),
        )
        .handleRaw("groupChatTranscription", (ctx) => rawVoice(ctx, "transcription"))
        .handleRaw("groupChatTranscriptionPoll", (ctx) => rawVoice(ctx, "poll"))
        .handleRaw("groupChatReadAloud", (ctx) => rawVoice(ctx, "read-aloud"))
        .handleRaw("groupChatVoiceRelease", (ctx) => rawVoice(ctx, "release"))
        .handle("groupChats", groupChats)
        .handle("groupChat", (ctx) => groupChat(ctx.params.chatID))
        .handle("groupChatCreate", (ctx) =>
          groupCall(async (request) => ({
            status: "ok",
            createdId: await Effect.runPromise(createChat(request, { ...ctx.payload, courseId: ctx.params.courseId })),
          })),
        )
        .handle("groupTaskChatOpen", (ctx) => {
          if (!isGatewayId(ctx.params.assignmentId) || !isGatewayId(ctx.params.partId))
            return Effect.succeed({ status: "refused" as const, httpStatus: 400, code: "invalid_request" })
          return groupCall(async (request) => {
            const createdId = await Effect.runPromise(
              openTaskChat(request, ctx.params.courseId, Number(ctx.params.assignmentId), Number(ctx.params.partId)),
            )
            return {
              status: "ok",
              createdId,
              createdUrl: groupChatWebUrl(request.origin, createdId),
            }
          })
        })
        .handle("groupChatPeople", (ctx) =>
          groupCall(async (request) => ({
            status: "ok",
            people: await Effect.runPromise(people(request, ctx.params.courseId)),
          })),
        )
        .handle("groupChatPost", (ctx) =>
          groupCall(
            async () => {
              await sendGroupChatMessage(ctx.params.chatID, ctx.payload)
              return { status: "ok" }
            },
            { renews: true },
          ),
        )
        .handle("groupChatWithdrawCard", (ctx) =>
          groupAction(ctx.params.chatID, { type: "withdraw", messageId: ctx.params.messageId }),
        )
        // Not through `groupCall`: a card's session the reader can't read says nothing about the chat itself.
        .handle("groupChatSharedSession", (ctx) =>
          Effect.tryPromise({
            try: () =>
              groupAuth(async (request) => ({
                status: "ok" as const,
                sharedSession: await Effect.runPromise(
                  readSharedSession(request, ctx.params.chatID, ctx.params.sharedSessionID),
                ),
              })),
            catch: sharedSessionFailure,
          }).pipe(Effect.catch((answer) => Effect.succeed(answer))),
        )
        .handle("groupChatWatch", (ctx) =>
          groupCall(
            async () => ({
              status: (await watchGroupChat(ctx.params.chatID, ctx.payload.clientID, ctx.payload.active))
                ? "ok"
                : "unreachable",
            }),
            // The watch reads the credential itself and its subscription renews on its own 401s.
            { renews: true },
          ),
        )
        .handle("course", course)
        .handle("share", share)
        .handle("shareReaders", shareReaders)
        .handle("shareAdd", shareAdd)
        .handle("shareRemove", shareRemove)
        .handle("assignments", assignments)
        .handle("assignment", assignment)
        .handle("turnIn", turnIn)
        .handle("toolActivityNotice", toolActivityNotice)
        .handle("toolActivityNoticeAcknowledge", toolActivityNoticeAcknowledge)
    )
  }),
).pipe(
  /**
   * ⚠ THE GATEWAY CALLS' HTTP CLIENT, PROVIDED ONCE FOR THE GROUP rather than rebuilt per request.
   * The group captures its context when the layer is built and hands it to every handler.
   */
  Layer.provide(FetchHttpClient.layer),
)

/** The org a course id names. A bare id, or none, is the home org. */
function orgOfCourse(courseId: string | undefined) {
  return courseId === undefined ? undefined : parseOrgScopedId(courseId)?.org
}

/**
 * A SUBJECT OFF THE PATH: the class literal, or a positive user id. jolliedu's `toSubject`, with the
 * literal matched first because it is the only non-numeric value either route accepts.
 */
function subjectOf(value: string) {
  if (value === Jolli.EVERYONE) return Jolli.EVERYONE
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}
