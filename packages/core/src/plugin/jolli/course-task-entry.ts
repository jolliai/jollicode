export * as JolliCourseTaskEntry from "./course-task-entry.js"

import { orgScopedId, parseCourseBinding, parseOrgScopedId, sameOrg } from "@opencode/jolli/org-scoped-id"
import { assignmentFromGateway, courseTaskChoices, courseTaskListings } from "./course-task-picker.js"
import { define } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { Jolli } from "@opencode/schema/jolli"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, DateTime, Effect, Layer, Schema, Scope } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Flag } from "../../flag.js"
import { Isolation } from "../../isolation.js"
import { Git } from "../../git.js"
import { KV } from "../../kv.js"
import { Location } from "../../location.js"
import { PermissionConstraints } from "../../permission/constraints.js"
import { Rpc } from "../../rpc.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { SessionStore } from "../../session/store.js"
import {
  fetchProfile,
  fetchStudentAssignment,
  fetchStudentAssignments,
  startTaskSession,
  turnInAssignment,
} from "./api.js"
import { assignmentGroupLines, assignmentSummary, todoAssignments } from "@opencode/jolli/assignment"
import { groupReadyOf } from "@opencode/jolli/group-ready"
import { projectCatalog, today } from "@opencode/jolli/catalog"
import { Brand } from "@opencode/util/brand"
import { JolliCourseTaskBinding } from "./course-task-binding.js"
import { JolliAuth } from "./auth.js"
import { JolliCourseOwner } from "./course-owner.js"
import { JolliCourseRequest } from "./course-request.js"
import { JolliCourseSessionClaim } from "./course-session-claim.js"
import { JolliHost } from "./host.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliSessionOpen } from "./session-open.js"
import { JolliCourseAssignmentTurnIn } from "./course-assignment-turn-in.js"
import type { AuthenticatedRequest } from "./gateway-auth.js"

const gatewayError = Schema.Struct({ error: Schema.String })
const whichAssignment = Schema.Struct({ courseId: Schema.String, assignmentId: Schema.String })

export const Definition = Rpc.define({
  id: "jolli.course-task",
  methods: {
    list: {
      input: Schema.Struct({}),
      output: Schema.Union([Schema.Struct({ assignments: Schema.Array(Jolli.CourseAssignmentChoice) }), gatewayError]),
    },
    tasks: {
      input: whichAssignment,
      output: Schema.Union([
        Schema.Struct({
          assignment: Schema.optionalKey(Jolli.CourseAssignmentChoice),
          tasks: Schema.Array(Jolli.CourseTaskChoice),
          unavailable: Schema.optionalKey(Schema.Array(Jolli.CourseTaskListing)),
          turnIn: Jolli.CourseTurnInStatus,
          group: Schema.optionalKey(Jolli.CourseAssignmentGroup),
        }),
        gatewayError,
      ]),
    },
    turnIn: {
      input: Schema.Struct({
        ...whichAssignment.fields,
        confirmationID: Schema.String,
        decision: Schema.Literals(["confirm", "reject"]),
      }),
      output: Jolli.CourseTurnInAnswer,
    },
    start: {
      input: Schema.Struct({
        ...JolliCourseTaskBinding.Task.fields,
        sessionID: SessionSchema.ID,
        courseId: Schema.String,
        assistantId: Schema.String,
        model: Model.Ref,
        groupID: Schema.optionalKey(Schema.Number),
      }),
      output: Schema.Union([
        Schema.Struct({ sessionID: SessionSchema.ID, opener: Schema.optionalKey(Schema.String) }),
        gatewayError,
      ]),
    },
    get: { input: Schema.Struct({ sessionID: SessionSchema.ID }), output: Schema.NullOr(JolliCourseTaskBinding.Task) },
  },
  events: {},
})

interface Interface {
  readonly list: () => Effect.Effect<typeof Definition.methods.list.output.Type>
  readonly tasks: (input: typeof whichAssignment.Type) => Effect.Effect<typeof Definition.methods.tasks.output.Type>
  readonly turnIn: (input: JolliCourseAssignmentTurnIn.Reply) => Effect.Effect<typeof Jolli.CourseTurnInAnswer.Type>
  /**
   * The same for the assistant's tool, which holds no signed client call: `confirm` is only for what `status` gave and
   * the student then approved in their own permission request. Not a method of {@link Definition}, so no client has it.
   */
  readonly toolTurnIn: {
    readonly status: (input: typeof whichAssignment.Type & { readonly askedFrom: Session.ID }) => Effect.Effect<
      | {
          readonly standing: typeof Jolli.CourseTurnInStatus.Type
          /** Whether confirming turns the work in now, not only says the student is ready. */
          readonly turnsIn: boolean
        }
      | undefined
    >
    readonly confirm: (
      input: Omit<JolliCourseAssignmentTurnIn.Reply, "decision">,
    ) => Effect.Effect<typeof Jolli.CourseTurnInAnswer.Type>
  }
  readonly start: (
    input: typeof Definition.methods.start.input.Type,
  ) => Effect.Effect<typeof Definition.methods.start.output.Type>
  readonly get: (
    input: typeof Definition.methods.get.input.Type,
  ) => Effect.Effect<typeof Definition.methods.get.output.Type>
}
export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseTaskEntry") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const isolation = yield* Isolation.Service
    const auth = yield* JolliAuth.Service
    const host = yield* JolliHost.Service
    const location = yield* Location.Service
    const sessions = yield* Session.Service
    const verified = yield* JolliCourseTaskBinding.Service
    const store = yield* SessionStore.Service
    const owners = yield* JolliCourseOwner.Service
    const kv = yield* KV.Service
    const http = yield* HttpClient.HttpClient
    const git = yield* Git.Service
    const interactive = yield* PermissionConstraints.ConfirmationChannel
    const localEnabled = interactive ? flags.enabled("jolli_session") : Effect.succeed(false)
    const enabled = Effect.andThen(Rpc.Interactive, (signed) => (signed ? localEnabled : Effect.succeed(false)))
    const gateway = <A, E>(request: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      request.pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      )
    const picker = Effect.gen(function* () {
      const snapshot = yield* host.load().pipe(Effect.timeout("5 seconds"))
      if (!snapshot?.catalog) return
      yield* auth.assertCurrent(snapshot.identity)
      const now = yield* Clock.currentTimeMillis
      const catalog = projectCatalog(snapshot.catalog, today(new Date(now)))
      return { now, catalog, raw: snapshot.catalog, identity: snapshot.identity }
    })
    const viewers = new Map<string, number>()
    const viewerMisses = new Map<string, number>()
    /**
     * The signed-in member in the organization `account` is scoped to, for telling their own group work from a
     * classmate's. Every organization has its own schema whose ids start at 1, so the same member has another id in
     * each: the profile is read in the request's own scope and kept per sign-in and organization. The credential's
     * subject stands in only in the home organization, the one the sign-in itself belongs to. The dialog works without
     * a viewer, so the read is bounded and one that failed is not tried again in that organization for a minute: a slow
     * gateway never holds every open of the dialog.
     */
    const viewerOf = Effect.fn("JolliCourseTaskEntry.viewer")(function* (account: AuthenticatedRequest) {
      const scope = account.request.scope
      const subject = account.identity.subject
      if (!scope && subject && /^[1-9]\d*$/.test(subject) && Number.isSafeInteger(Number(subject)))
        return Number(subject)
      const key = JSON.stringify([account.request.identity, scope?.tenantSlug, scope?.orgSlug])
      const known = viewers.get(key)
      if (known !== undefined) return known
      const now = yield* Clock.currentTimeMillis
      if ((viewerMisses.get(key) ?? 0) > now) return undefined
      return yield* gateway(fetchProfile(account.request)).pipe(
        Effect.timeout("3 seconds"),
        Effect.map((profile) => {
          viewers.set(key, profile.userId)
          return profile.userId
        }),
        Effect.catch((cause) => {
          viewerMisses.set(key, now + 60_000)
          return Effect.logWarning("Jolli: the signed-in member could not be read for a group assignment", {
            cause,
          }).pipe(Effect.as(undefined))
        }),
      )
    })
    const details = Effect.fn("JolliCourseTaskEntry.details")(function* (input: typeof whichAssignment.Type) {
      const target = JolliCourseAssignmentTurnIn.target(input)
      if (!target) return
      const data = yield* picker
      const course = data?.catalog.courses.find(
        (course) =>
          course.id === input.courseId &&
          !course.isStaff &&
          (course.entryState === "open" || course.entryState === "ended"),
      )
      if (!data || !course) return
      const account = yield* auth.request(target.org)
      if (!account) return
      yield* auth.assertCurrent(data.identity)
      const assignment = yield* gateway(fetchStudentAssignment(account.request, target.courseId, target.assignmentId))
      yield* auth.assertCurrent(data.identity)
      if (assignment.courseId !== target.courseId || assignment.id !== target.assignmentId) return
      // Read only at group work, where each member's sessions are their own, in the assignment's organization.
      const viewerId = assignment.group ? yield* viewerOf(account) : undefined
      yield* auth.assertCurrent(data.identity)
      const projected = yield* assignmentFromGateway(
        assignment,
        course,
        data.now,
        verified,
        viewerId,
        account.request.origin,
      )
      return {
        ...data,
        course,
        assignment,
        viewerId,
        projected: course.entryState === "open" ? projected : { ...projected, readyToTurnIn: false },
        org: target.org,
        open: course.entryState === "open",
      }
    })
    const turnInWhile = (allowed: Effect.Effect<boolean>, words?: { reopen: string; check: string }) =>
      JolliCourseAssignmentTurnIn.make({
        ...(words ? { words } : {}),
        enabled: allowed,
        isCurrent: (identity) =>
          auth.assertCurrent(identity).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        read: (input) => details(input).pipe(Effect.orElseSucceed(() => undefined)),
        send: (input, read, handIn) =>
          Effect.gen(function* () {
            const target = JolliCourseAssignmentTurnIn.target(input)
            if (!target) return
            const account = yield* auth.request(target.org)
            if (!account) return
            yield* auth.assertCurrent(read.identity)
            if (!(yield* allowed)) return
            const group = read.assignment.group
            const ready = groupReadyOf(group, read.viewerId)
            const result = yield* gateway(
              turnInAssignment(account.request, {
                ...target,
                ...(group
                  ? {
                      expectedGroup: {
                        id: group.id,
                        memberIds: group.members.map((member) => member.id),
                        ...(ready ? { turnsIn: ready.waitingOn.length === 0 } : {}),
                      },
                    }
                  : {}),
                // The tasks that take several chats, submitted with the chats the confirmation listed.
                handIn,
              }),
            )
            yield* auth.assertCurrent(read.identity)
            if (
              result.courseId === target.courseId &&
              result.id === target.assignmentId &&
              result.group?.id === group?.id
            )
              return result
          }).pipe(Effect.orElseSucceed(() => undefined)),
      })
    const turnIn = yield* turnInWhile(enabled)
    // Its own confirmations, so neither the dialog nor the tool answers one the other showed.
    const toolTurnIn = yield* turnInWhile(localEnabled, {
      reopen:
        "This confirmation turned nothing in: it no longer stands. Ask to turn the assignment in again to see where it stands now.",
      check: "Ask to turn the assignment in again to see where it stands: nothing is sent until you confirm.",
    })

    return Service.of({
      list: Effect.fn("JolliCourseTaskEntry.list")(function* () {
        if (!(yield* enabled)) return { error: `Open course assignments in ${Brand.name} on this computer.` }
        return yield* Effect.gen(function* () {
          const data = yield* picker
          if (!data) return { error: "Couldn't read your courses. Check that you're signed in to Jolli." }
          const courses = data.catalog.courses.filter(
            (course) => !course.isStaff && (course.entryState === "open" || course.entryState === "ended"),
          )
          const lists = yield* Effect.forEach(
            courses,
            (course) =>
              Effect.gen(function* () {
                const target = parseOrgScopedId(course.id)
                if (!target) return
                const account = yield* auth.request(target.org)
                if (!account) return
                yield* auth.assertCurrent(data.identity)
                const list = yield* gateway(fetchStudentAssignments(account.request, target.id))
                return { course, list }
              }).pipe(Effect.orElseSucceed(() => undefined)),
            { concurrency: 4 },
          )
          yield* auth.assertCurrent(data.identity)
          const ready = lists.filter((item) => item !== undefined)
          if (courses.length && !ready.length) return { error: "Couldn't read your course assignments. Try again." }
          const completed = ready.flatMap((entry) =>
            entry.list.completed.flatMap((item) =>
              item.progress.turnedInAt && item.tasks?.some((task) => task.workedIn === "jolli_code")
                ? [{ ...assignmentSummary(entry.course, item), turnedInAt: item.progress.turnedInAt }]
                : [],
            ),
          )
          return {
            assignments: [
              ...todoAssignments(
                ready.filter((entry) => entry.course.entryState === "open"),
                data.now,
              ),
              ...completed,
            ].map((assignment) => ({
              ...assignment,
              id: orgScopedId(parseOrgScopedId(assignment.courseId)?.org, assignment.id),
            })),
          }
        }).pipe(Effect.orElseSucceed(() => ({ error: "Couldn't read your course assignments. Try again." })))
      }),
      tasks: Effect.fn("JolliCourseTaskEntry.tasks")(function* (input) {
        if (!(yield* enabled)) return { error: `Open course assignments in ${Brand.name} on this computer.` }
        return yield* Effect.gen(function* () {
          const data = yield* details(input)
          if (!data) return { error: "Couldn't confirm this course assignment." }
          const group = data.assignment.group
          const tasks = data.open
            ? courseTaskChoices(data.projected, data.catalog, data.raw.models, data.org, data.now)
            : []
          return {
            assignment: {
              ...assignmentSummary(data.course, data.assignment),
              id: input.assignmentId,
              ...(data.assignment.progress.turnedInAt && { turnedInAt: data.assignment.progress.turnedInAt }),
            },
            tasks,
            unavailable: courseTaskListings(data.projected, tasks, {
              org: data.org,
              open: data.open,
              assignmentClosed: data.assignment.status === "closed",
              catalog: data.catalog,
              now: data.now,
            }),
            turnIn: yield* turnIn.status(input, data),
            ...(group
              ? {
                  group: {
                    id: group.id,
                    name: group.name,
                    members: group.members.flatMap((member) => (member.name ? [member.name] : [])),
                    lines: assignmentGroupLines(group),
                    // The viewer's own hand-in reads "Handed in"; only one told apart by id names a classmate.
                    submitted: data.projected.tasks.flatMap((task) =>
                      task.handedInAt
                        ? [
                            task.handedInByClassmate
                              ? `${task.title} · Handed in by ${task.handedInByName ?? "a group member"}`
                              : `${task.title} · Handed in`,
                          ]
                        : [],
                    ),
                  },
                }
              : {}),
          }
        }).pipe(Effect.orElseSucceed(() => ({ error: "Couldn't read the assignment's tasks. Try again." })))
      }),
      turnIn: turnIn.reply,
      toolTurnIn: {
        status: Effect.fn("JolliCourseTaskEntry.toolTurnIn.status")(function* (input) {
          if (!(yield* localEnabled)) return
          const data = yield* details(input).pipe(Effect.orElseSucceed(() => undefined))
          if (!data) return
          return {
            standing: yield* toolTurnIn.status(input, { ...data, askedFrom: input.askedFrom }),
            turnsIn: JolliCourseAssignmentTurnIn.turnsIn(data),
          }
        }),
        confirm: (input) => toolTurnIn.reply({ ...input, decision: "confirm" }),
      },
      start: Effect.fn("JolliCourseTaskEntry.start")(function* (input) {
        if (!(yield* enabled)) return { error: `Start course assignments in ${Brand.name} on this computer.` }
        if (!(yield* flags.enabled("same_user_isolation"))) {
          yield* isolation.requireOnRestart
          return { error: Isolation.restartMessage }
        }
        const binding = { courseId: input.courseId, assistantId: input.assistantId }
        const target = parseCourseBinding(binding)
        const assignment = parseOrgScopedId(input.assignmentId)
        const part = parseOrgScopedId(input.partId)
        if (!target || !assignment || !part || !sameOrg(assignment.org, target.org) || !sameOrg(part.org, target.org))
          return { error: "The assignment, task and course must belong to the same organization." }
        return yield* Effect.gen(function* () {
          const account = yield* auth.request(target.org)
          if (!account) return { error: "Sign in to Jolli first." }
          yield* JolliCourseRequest.grant({ type: "course", selection: binding, target }, input.model, {
            host,
            identity: account.identity,
          })
          const sessionID = input.sessionID
          const variant = input.model.variant ?? "default"
          const existing = yield* store.get(sessionID)
          const previous = JolliCourseTaskBinding.decode(yield* kv.get(JolliCourseTaskBinding.key(sessionID)))
          const proof = previous._tag === "Some" ? previous.value : undefined
          // A start that stopped between creating the Session and writing its proof left an empty Session. A retry
          // with the same ID finishes claiming it; the ownership and binding checks below still apply.
          const adopted =
            existing !== undefined &&
            proof === undefined &&
            JolliSessionBinding.marked(existing.metadata) &&
            !existing.parentID &&
            !existing.fork &&
            (yield* store.messages({ sessionID, limit: 1 })).length === 0
          if (existing && !adopted) {
            if (
              !proof ||
              proof.owner !== JolliCourseOwner.fingerprint(account.identity) ||
              proof.courseId !== input.courseId ||
              proof.assistantId !== input.assistantId ||
              proof.task.assignmentId !== input.assignmentId ||
              proof.task.partId !== input.partId ||
              proof.groupID !== input.groupID ||
              proof.createdAt !== DateTime.toEpochMillis(existing.time.created) ||
              existing.location.directory !== location.directory ||
              existing.location.workspaceID !== location.workspaceID ||
              existing.model?.id !== input.model.id ||
              existing.model?.providerID !== input.model.providerID ||
              existing.model?.variant !== variant
            )
              return { error: "That session id is already in use." }
          }
          const startHead =
            existing && !adopted
              ? proof?.startHead
              : yield* git.repo
                  .discover(location.directory)
                  .pipe(
                    Effect.flatMap((repository) =>
                      repository ? git.history.head(repository) : Effect.succeed(undefined),
                    ),
                  )
          const started = yield* gateway(
            startTaskSession(account.request, {
              courseId: target.courseId,
              assignmentId: assignment.id,
              partId: part.id,
              publicSessionId: sessionID,
            }),
          )
          if (
            started.binding.courseId !== String(target.courseId) ||
            started.binding.assistantId !== String(target.assistantId) ||
            started.groupId !== input.groupID
          )
            return { error: "The assignment's course or group changed. Open the assignment again." }
          yield* auth.assertCurrent(account.identity)
          if (!(yield* enabled)) return { error: "Course chats are turned off here." }
          const session =
            existing ??
            (yield* sessions.create({ id: sessionID, location, model: input.model, metadata: { jolli: binding } }))
          if (
            session.model?.id !== input.model.id ||
            session.model?.providerID !== input.model.providerID ||
            session.model?.variant !== variant
          )
            return { error: "The task session's course, model or folder changed." }
          const claimed = yield* JolliCourseSessionClaim.claim({ store, owners, auth }, session, {
            binding,
            location,
            identity: account.identity,
          })
          if (claimed === "mismatch") return { error: "The task session's course, model or folder changed." }
          if (claimed === "owned") return { error: "Couldn't keep the task session with your account." }
          yield* kv.set(JolliCourseTaskBinding.key(session.id), {
            ...binding,
            owner: JolliCourseOwner.fingerprint(account.identity),
            createdAt: DateTime.toEpochMillis(session.time.created),
            ...(startHead === undefined ? {} : { startHead }),
            ...(started.groupId === undefined ? {} : { groupID: started.groupId }),
            task: { assignmentId: input.assignmentId, partId: input.partId },
          })
          const record = yield* JolliSessionOpen.write(kv, session.id, started.opener)
          return { sessionID: session.id, ...(record.text === undefined ? {} : { opener: record.text }) }
        }).pipe(
          Effect.orElseSucceed(() => ({ error: "This task can't start with your current course account or model." })),
        )
      }),
      get: Effect.fn("JolliCourseTaskEntry.get")(function* (input) {
        if (!(yield* enabled)) return null
        return (yield* verified(input.sessionID))?.proof.task ?? null
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Isolation.node,
    Flag.node,
    JolliCourseTaskBinding.node,
    Git.node,
    JolliAuth.node,
    JolliHost.node,
    JolliCourseOwner.node,
    Location.node,
    Session.node,
    SessionStore.node,
    KV.node,
    httpClient,
    PermissionConstraints.confirmationChannelNode,
  ],
})

export const Plugin = define<Service | Scope.Scope>({
  id: "jolli.course-task",
  effect: Effect.fn(function* (ctx) {
    const tasks = yield* Service
    yield* ctx.rpc.register(Definition, tasks).pipe(Effect.orDie)
  }),
})
