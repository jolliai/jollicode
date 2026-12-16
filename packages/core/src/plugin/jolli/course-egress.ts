export * as JolliCourseEgress from "./course-egress.js"

import type { CourseBinding } from "@opencode/jolli/binding"
import { blockedText, firstHit } from "@opencode/jolli/egress-data-rules"
import { bindingOf, egressOrg, parseEgressHeader, type EgressMode } from "@opencode/jolli/egress-step"
import { ENGINE_VERSION } from "@opencode/jolli/egress-rules"
import { parseCourseBinding } from "@opencode/jolli/org-scoped-id"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Cause, Clock, Context, Duration, Effect, FiberSet, Layer, Result } from "effect"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { Location } from "../../location.js"
import { PermissionConstraints } from "../../permission/constraints.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionRequestContext } from "../../session/request-context.js"
import { SessionStore } from "../../session/store.js"
import { JolliAuth } from "./auth.js"
import { delegatedInputs } from "./course-delegation.js"
import {
  dataRuleTexts,
  isSubagentReport,
  outletPayload,
  scan,
  type Evidence,
  type Payload,
  type Scan,
} from "./course-egress-evidence.js"
import { compactedEvidence } from "./course-egress-history.js"
import { returnedEvidence, type ReportInput } from "./course-egress-return.js"
import { JolliCourseOwner } from "./course-owner.js"
import { JolliEgressRuleStore } from "./egress-rule-store.js"
import { JolliEgressState } from "./egress-state.js"
import { egressMode, JolliEgressSteps } from "./egress-step.js"
import type { AccountIdentity } from "./gateway-auth.js"
import { JolliHost } from "./host.js"
import { JolliSessionBinding } from "./session-binding.js"
import { childReceiptTag, type ChildReceipt } from "./egress-child-receipt.js"

type GatewayWait = <A>(effect: Effect.Effect<A>, unavailable: NoInfer<A>) => Effect.Effect<A>

interface AcceptedResponse {
  readonly envelope: SessionRequestEnvelope
  readonly identity: AccountIdentity
  readonly course: CourseBinding
  readonly gatewayRequestID: string
  readonly header: string | undefined
  readonly evidence?: Evidence
  readonly checkpointID?: SessionMessage.ID
  readonly continuation?: { readonly messageID: SessionMessage.ID; readonly sequence: number }
  readonly reports?: ReadonlyArray<ReportInput>
  readonly live: Effect.Effect<boolean>
  readonly childReceipts?: boolean
}

interface Interface {
  readonly accepted: (response: AcceptedResponse) => Effect.Effect<void>
  readonly completed: (envelope: SessionRequestEnvelope) => Effect.Effect<void>
  /** Ends the step's signing key, whatever the outcome: a backgrounded program cannot act on the step's evidence. */
  readonly finished: (envelope: SessionRequestEnvelope) => Effect.Effect<void>
  readonly forStep: (
    envelope: SessionRequestEnvelope,
  ) => Effect.Effect<Pick<JolliEgressSteps.Receipt, "binding" | "through"> | undefined>
  readonly scanForTool: (input: CheckInput, payload: Payload | undefined) => Effect.Effect<ScanResult | undefined>
  readonly enabled: Effect.Effect<boolean>
  readonly declaration: (
    identity: AccountIdentity,
    course: CourseBinding,
  ) => Effect.Effect<ReturnType<typeof JolliEgressRuleStore.declaration>>
  readonly authorizeOutlet: (input: PermissionConstraints.Input) => Effect.Effect<PermissionConstraints.Constraint>
  readonly reportBlockedShell: (
    input: CheckInput,
    parentCallId: string,
    result: ScanResult | undefined,
  ) => Effect.Effect<void>
}

type CheckInput = Pick<PermissionConstraints.Input, "action" | "sessionID" | "source"> & {
  readonly executionType?: PermissionConstraints.Execution["type"]
}

interface ScanResult {
  readonly type: Scan | "off" | "closed" | "closure-recorded"
  readonly mode?: "off" | "shadow" | "enforce"
  /** The refusal text of a call that carried a match for one of the institution's data rules. */
  readonly blocked?: string
  /** Why the step's data rules left the call unchecked: no grant, no device set, or one that is not the set named. */
  readonly reason?: "data-rule-grant" | "data-rule-unavailable" | "data-rule-rejected"
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseEgress") {}

const revision = /^[a-zA-Z0-9._-]{1,64}$/
const outlets = new Set(["shell", "webfetch", "websearch"])
const maxPendingChecks = 32

const toolStep = (input: CheckInput) =>
  Effect.gen(function* () {
    if (input.executionType !== "fetch" && input.executionType !== "shell" && !outlets.has(input.action)) return
    const envelope = yield* SessionRequestContext.ToolOrigin
    if (
      envelope?.kind !== "primary" ||
      envelope.session.id !== input.sessionID ||
      !JolliSessionBinding.marked(envelope.session.metadata) ||
      input.source?.type !== "tool" ||
      input.source.messageID !== envelope.assistantMessageID
    )
      return
    return envelope
  })

/** Record checks for blocked outlet attempts while the course release gate is closed. */
export const registerOutletChecks = Effect.fn("JolliCourseEgress.registerOutletChecks")(function* (
  egress: Pick<Interface, "scanForTool"> &
    Partial<Pick<Interface, "enabled" | "authorizeOutlet" | "reportBlockedShell">>,
) {
  const constraints = yield* PermissionConstraints.Service
  const database = yield* Database.Service
  const requiresPayload = (sessionID: PermissionConstraints.Input["sessionID"]) =>
    JolliSessionBinding.isProtected(database.db, sessionID)
  if (egress.enabled && egress.authorizeOutlet)
    yield* constraints.registerOutlet({ enabled: egress.enabled, authorize: egress.authorizeOutlet, requiresPayload })
  const checks = yield* FiberSet.make<void, never>()
  const reported = new WeakSet<PermissionConstraints.Execution>()
  yield* constraints.register(
    Effect.fnUntraced(function* (input) {
      const check = {
        action: input.action,
        sessionID: input.sessionID,
        source: input.source,
        executionType: input.execution?.type,
      }
      if (
        input.execution?.type === "fetch" &&
        input.execution.codeModeHTTP &&
        egress.enabled &&
        (yield* egress.enabled)
      )
        return { effect: "allow" as const }
      if (!(yield* toolStep(check))) return { effect: "allow" as const }
      const payload = outletPayload(input)
      const shell = input.execution?.type === "shell" ? input.execution : undefined
      const shellParent = shell?.codeModeParent
      if (shell && shellParent && egress.reportBlockedShell && egress.enabled && (yield* egress.enabled)) {
        // One command asks for each permission it needs (external_directory, shell) under the same execution, and a
        // later reply can evaluate it again. It is still one child call, so it is reported once.
        if (reported.has(shell)) return { effect: "allow" as const }
        reported.add(shell)
        // The step discards its signing key once its tool calls complete.
        const result = yield* egress.scanForTool(check, payload)
        yield* egress.reportBlockedShell(check, shellParent, result)
        return { effect: "allow" as const }
      }
      if ((yield* FiberSet.size(checks)) >= maxPendingChecks) {
        yield* Effect.logDebug("Jolli course outlet check", { result: "unchecked" })
        return { effect: "allow" as const }
      }
      // Distinct tools and redirects from a single assistant message each get their own check.
      yield* FiberSet.run(
        checks,
        egress.scanForTool(check, payload).pipe(
          Effect.flatMap((result) =>
            result
              ? Effect.logDebug("Jolli course outlet check", {
                  result: result.type,
                  mode: result.mode,
                  reason: result.reason,
                })
              : Effect.void,
          ),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.logDebug("Jolli course outlet check", { result: "unchecked" }),
          ),
          Effect.provideService(PermissionConstraints.Execution, undefined),
        ),
        { startImmediately: false },
      )
      return { effect: "allow" as const }
    }),
    { requiresPayload },
  )
})

/**
 * Bounds the `x-jolli-egress` header parsed. Its fields together reach about 375 characters (mode, a 16 hex rules
 * revision, a 32 byte key, a 16 hex `org` and an `org_grant` of up to 256), so a cap at 256 dropped valid headers.
 */
const MAX_EGRESS_HEADER = 1024

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const flags = yield* Flag.Service
    const location = yield* Location.Service
    const store = yield* SessionStore.Service
    const auth = yield* JolliAuth.Service
    const host = yield* JolliHost.Service
    const owners = yield* JolliCourseOwner.Service
    const steps = yield* JolliEgressSteps.Service
    const state = yield* JolliEgressState.Service
    const enabled = flags.enabled("jolli_course_egress")
    const bundledVerified = yield* Effect.cached(JolliEgressRuleStore.verifyBundledVectors())
    const ordinals = new WeakMap<JolliEgressSteps.Receipt, number>()
    const here = (session: SessionRequestEnvelope["session"]) =>
      session.location.directory === location.directory && session.location.workspaceID === location.workspaceID
    const admissions = (sessionID: SessionRequestEnvelope["session"]["id"]) =>
      SessionAdmission.snapshot(sessionID).pipe(
        Effect.provideService(Database.Service, database),
        Effect.map((items) => items.filter((item) => !("command" in item) || item.command.ranges.length > 0)),
      )
    const currentReceipt = Effect.fnUntraced(function* (envelope: SessionRequestEnvelope) {
      if (!here(envelope.session)) return
      const receipt = steps.of(envelope)
      if (receipt && (yield* receipt.current)) return receipt
    })
    const reportChild = Effect.fnUntraced(function* (
      envelope: SessionRequestEnvelope,
      receipt: JolliEgressSteps.Receipt,
      parentCallId: string,
      toolName: ChildReceipt["toolName"],
      kind: ChildReceipt["kind"],
    ) {
      if (
        !receipt.reportChild ||
        !/^[!-~]{1,256}$/.test(parentCallId) ||
        !(yield* receipt.current) ||
        steps.of(envelope) !== receipt
      )
        return false
      const toolIndex = ordinals.get(receipt) ?? 0
      if (toolIndex > 1000) return false
      ordinals.set(receipt, toolIndex + 1)
      return yield* receipt.reportChild({
        conversationId: envelope.session.id,
        requestId: receipt.binding.requestId,
        parentCallId,
        toolName,
        toolIndex,
        kind,
        mode: receipt.binding.mode,
        engine: ENGINE_VERSION,
        rules: receipt.binding.rules,
      })
    })

    const isClosed = Effect.fnUntraced(function* (envelope: SessionRequestEnvelope, receipt: JolliEgressSteps.Receipt) {
      const watermarks = yield* state.read(envelope.session.id)
      return (
        (watermarks !== undefined && watermarks.closed > 0 && watermarks.closed >= receipt.through) ||
        (yield* state.ancestorClosed(receipt.ancestors))
      )
    })
    /** Close the session's outlets for the step's turn, unless `refuse` names a result to return first. */
    const closeOutlets = (
      envelope: SessionRequestEnvelope,
      receipt: JolliEgressSteps.Receipt,
      refuse: Effect.Effect<ScanResult["type"] | undefined>,
    ) =>
      database.db
        .transaction(() =>
          Effect.gen(function* (): Effect.fn.Return<ScanResult["type"]> {
            if (!(yield* receipt.current) || steps.of(envelope) !== receipt) return "unchecked"
            if (yield* state.ancestorClosed(receipt.ancestors)) return "closed"
            if (receipt.through === 0) return "unchecked"
            const watermarks = yield* state.read(envelope.session.id)
            if (!watermarks) return "unchecked"
            if (receipt.through <= watermarks.closed) return "closed"
            const refused = yield* refuse
            if (refused) return refused
            const closed = yield* state.close(envelope.session.id, receipt.through)
            return closed ? "closure-recorded" : "unchecked"
          }),
        )
        .pipe(Effect.orDie)
    /**
     * The verdict the step's data rule device set gives a call, or undefined when the call goes on to the built-in
     * check: no set to enforce, a call that is no outlet, a shell command the engine cannot read, or no match. A match
     * closes the outlets under every mode. A set that cannot be checked (no grant, a set not downloaded or not the one
     * named, text not all known) answers `unchecked` with its reason, and the call still goes on to the built-in check.
     */
    const dataRules = Effect.fnUntraced(function* (
      envelope: SessionRequestEnvelope,
      receipt: JolliEgressSteps.Receipt,
      payload: Payload | undefined,
      stepMode: EgressMode,
      ensureRules: JolliEgressSteps.Receipt["ensureRules"],
      wait: GatewayWait,
    ): Effect.fn.Return<ScanResult | undefined> {
      const org = yield* wait(egressOrg(receipt.binding), "unknown")
      if (org === "none") return
      const mode = stepMode === "unknown" ? undefined : stepMode
      // The table is no part of a data rule's match: the bundled one says what a call is if the step's is not at hand.
      const ensured = ensureRules ? yield* ensureRules : "unavailable"
      const rules =
        ensured !== "unavailable" && ensured.revision === receipt.binding.rules
          ? ensured
          : JolliEgressRuleStore.bundled()
      if (!rules) return { type: "unchecked", mode }
      const texts = Result.try(() => dataRuleTexts(payload, rules))
      if (Result.isFailure(texts)) return { type: "unchecked", mode }
      // A shell command the engine cannot read is never refused for a data rule, as at the gateway, which records it.
      // That leaves nothing out: the session gate refuses every shell command in a course session, readable or not.
      if (texts.success === "not-outlet" || texts.success === "unreadable") return
      if (yield* isClosed(envelope, receipt)) return { type: "closed", mode }
      if (texts.success === "unchecked" || org === "unknown") return { type: "unchecked", mode }
      if (org.grant === undefined || !receipt.deviceSet) return { type: "unchecked", mode, reason: "data-rule-grant" }
      const set = yield* wait(receipt.deviceSet(org.revision, org.grant), "unavailable")
      if (set === "unavailable") return { type: "unchecked", mode, reason: "data-rule-unavailable" }
      if (set === "rejected") return { type: "unchecked", mode, reason: "data-rule-rejected" }
      const matched = texts.success
      const hit = Result.try(() => firstHit(set, matched, receipt.students ?? []))
      if (Result.isFailure(hit)) return { type: "unchecked", mode }
      if (!hit.success) return
      const type = yield* closeOutlets(envelope, receipt, Effect.succeed(undefined))
      if (type !== "closure-recorded") return { type, mode }
      return { type, mode, blocked: blockedText(set.institution, hit.success.title) }
    })

    /** The built-in check of a call against the step's student evidence; only `enforce` closes the outlets. */
    const builtIn = Effect.fnUntraced(function* (
      envelope: SessionRequestEnvelope,
      receipt: JolliEgressSteps.Receipt,
      payload: Payload | undefined,
      mode: EgressMode,
      ensureRules: JolliEgressSteps.Receipt["ensureRules"],
    ): Effect.fn.Return<ScanResult> {
      if (mode === "off") return { type: "off", mode }
      if (mode === "unknown" || !ensureRules) return { type: "unchecked" }
      const rules = yield* ensureRules
      if (
        rules === "unavailable" ||
        rules.revision !== receipt.binding.rules ||
        !(yield* receipt.current) ||
        steps.of(envelope) !== receipt
      )
        return { type: "unchecked" }
      const evidence = receipt.evidence
      const returned =
        evidence?.sources.some(isSubagentReport) &&
        receipt.course &&
        (yield* returnedEvidence({
          db: database.db,
          store,
          envelope,
          steps,
          course: receipt.course,
          evidence,
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.succeed([]),
          ),
          Effect.orDie,
        ))
      const compacted =
        evidence && payload && receipt.checkpointID
          ? yield* compactedEvidence(database.db, envelope.session.id, receipt.checkpointID).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.succeed(undefined),
              ),
              Effect.orDie,
            )
          : undefined
      if ((returned || receipt.checkpointID) && (!(yield* receipt.current) || steps.of(envelope) !== receipt))
        return { type: "unchecked" }
      const type = scan(
        evidence && {
          student: compacted ? [...evidence.student, ...compacted.student] : evidence.student,
          sources: compacted ? [...evidence.sources, ...compacted.sources] : evidence.sources,
          incomplete: evidence.incomplete || receipt.checkpointID !== undefined,
          returned: returned || undefined,
        },
        payload,
        rules,
      )
      if (mode !== "enforce" || type === "not-outlet") return { type, mode }

      const outcome = yield* closeOutlets(
        envelope,
        receipt,
        Effect.gen(function* () {
          if (type !== "matched") return type
          // An input omitted from the request could have contained the matched value itself.
          if (!receipt.studentSnapshotComplete || !(yield* receipt.studentSnapshotComplete))
            return "matched-incomplete" as const
        }),
      )
      return { type: outcome, mode }
    })

    const service: Interface = {
      enabled,
      declaration: Effect.fn("JolliCourseEgress.declaration")(function* (identity, course) {
        const target = parseCourseBinding(course)
        if (
          !target ||
          !(yield* enabled) ||
          !(yield* bundledVerified) ||
          !host.supportsChildReceipts ||
          !host.sendChildReceipt
        )
          return
        if (!(yield* host.supportsChildReceipts(identity, target.org))) return
        // `org` names the device set held for this login and org, which the gateway can admit the step against.
        return JolliEgressRuleStore.declaration(
          JolliEgressRuleStore.bundled(),
          yield* host.heldEgressOrg(identity, target.org),
        )
      }),
      accepted: Effect.fn("JolliCourseEgress.accepted")(function* (input) {
        if (input.envelope.kind !== "primary" || !input.envelope.assistantMessageID || !here(input.envelope.session))
          return
        const target = parseCourseBinding(input.course)
        if (!target) return
        // A step without the header was sent without this client's guard. Only the opt-in course egress trial looks up
        // its mode and device set; otherwise every course tool call would cost gateway lookups and closure writes.
        if (input.header === undefined && !(yield* enabled)) return
        // The gateway binds a step's data rule grant to its session, or a subagent's to its parent's.
        const orgSession = {
          session: input.envelope.session.parentID ?? input.envelope.session.id,
          space: target.courseId,
          agent: target.assistantId,
        }
        const parsed =
          input.header !== undefined && input.header.length <= MAX_EGRESS_HEADER
            ? parseEgressHeader(input.header)
            : undefined
        // Without the header only the session form of the mode lookup can say which mode and device set it was
        // admitted with. The step has no key, so no Code Mode receipt can be signed for it.
        const recheck =
          input.header === undefined
            ? yield* Effect.cached(host.readEgressSession(input.identity, target.org, orgSession))
            : undefined
        const policy = recheck
          ? bindingOf(
              undefined,
              input.gatewayRequestID,
              Effect.map(recheck, (found) => found?.mode ?? "unknown"),
              { session: orgSession, readOrg: Effect.map(recheck, (found) => found?.org ?? "unknown") },
            )
          : parsed && { ...parsed, orgSession, requestId: input.gatewayRequestID }
        if (
          !policy ||
          (!recheck && (policy.mode === "unknown" || policy.key?.length !== 32 || !revision.test(policy.rules)))
        )
          return

        const students = input.envelope.sources.filter(
          (source) =>
            source.role === "user" &&
            source.origin === "interactive" &&
            source.texts.some((text) => text.trim() !== "") &&
            SessionRequestContext.command(input.envelope, source.messageID)?.ranges.length !== 0,
        )
        if (students.some((source) => !source.messageID || source.sequence === undefined)) return
        if (students.length === 0 && !input.envelope.session.parentID && !input.continuation) return
        const visible = new Map(students.map((source) => [source.messageID, source.sequence]))
        const sessionID = input.envelope.session.id
        const account = JolliCourseOwner.fingerprint(input.identity)
        const generation = input.identity.generation
        const current = Effect.gen(function* () {
          if (!(yield* input.live) || !(yield* flags.enabled("jolli_session"))) return false
          const active = yield* auth.current()
          if (!active || active.generation !== generation || JolliCourseOwner.fingerprint(active) !== account)
            return false
          const session = yield* store.get(sessionID)
          if (!session || !here(session)) return false
          const selected = yield* JolliSessionBinding.read(store, sessionID)
          return (
            selected.type === "course" &&
            selected.selection.courseId === input.course.courseId &&
            selected.selection.assistantId === input.course.assistantId &&
            (yield* owners.allows(sessionID, active))
          )
        })
        const accepted = yield* database.db
          .transaction(() =>
            Effect.gen(function* () {
              if (!(yield* current)) return
              const promoted = (yield* admissions(sessionID)).filter((item) => item.origin === "interactive")
              const matched = promoted.filter((item) => visible.get(item.messageID) === item.sequence)
              if (matched.length !== visible.size) return
              const anchor = input.continuation
              const last = anchor
                ? promoted.find((item) => item.messageID === anchor.messageID && item.sequence === anchor.sequence)
                : matched.reduce<(typeof matched)[number] | undefined>(
                    (latest, item) => (latest === undefined || item.sequence > latest.sequence ? item : latest),
                    undefined,
                  )
              if (anchor && (!last || ((yield* state.read(sessionID))?.seen ?? 0) < anchor.sequence)) return
              const delegated = last ? undefined : (yield* delegatedInputs(database.db, input.envelope)).at(-1)
              if (!last && !delegated) return
              const lineage = yield* state.lineage(sessionID)
              if (!lineage) return
              const ancestors: JolliEgressState.VisibleAncestor[] = []
              const remaining = new Set(matched.map((item) => item.sequence))
              for (const source of lineage) {
                let through = 0
                if (!source.fork) remaining.clear()
                if (remaining.size > 0) {
                  const copied = new Set(
                    (yield* admissions(source.sessionID))
                      .filter((item) => item.origin === "interactive")
                      .map((item) => item.sequence),
                  )
                  for (const sequence of remaining) {
                    if (copied.has(sequence)) {
                      through = Math.max(through, sequence)
                      continue
                    }
                    remaining.delete(sequence)
                  }
                }
                // Only forked messages have native proof of copying. A parent link alone has no visible watermark.
                ancestors.push({ ...source, through })
              }
              if (last && !anchor) {
                const first = promoted.reduce((min, item) => Math.min(min, item.sequence), last.sequence)
                yield* state.markSeen(sessionID, { first, through: last.sequence })
              }
              return { last, ancestors, delegated }
            }),
          )
          .pipe(Effect.orDie)
        if (!accepted) return
        const last = accepted.last
        const receiptKey = policy.key
        const sendChildReceipt = host.sendChildReceipt
        steps.bind(input.envelope, {
          binding: policy,
          through: last?.sequence ?? 0,
          ancestors: accepted.ancestors,
          evidence: policy.mode === "off" ? undefined : input.evidence,
          checkpointID: policy.mode === "off" ? undefined : input.checkpointID,
          course: input.course,
          reports: input.reports,
          studentSnapshotComplete: input.continuation
            ? undefined
            : last &&
              Effect.map(admissions(sessionID), (promoted) => {
                const earlier = promoted.filter(
                  (item) => item.origin === "interactive" && item.sequence <= last.sequence,
                )
                return (
                  earlier.length === visible.size &&
                  earlier.every((item) => visible.get(item.messageID) === item.sequence)
                )
              }),
          // Data rules also run under `off`, and classify a call by the step's table.
          ensureRules:
            policy.rules === "" ? undefined : host.ensureEgressRules(input.identity, target.org, policy.rules),
          students: input.evidence?.student,
          deviceSet: (revision, grant) =>
            host.egressDeviceSet(input.identity, target.org, { session: orgSession, revision, grant }),
          reportChild:
            input.childReceipts && sendChildReceipt && receiptKey
              ? (receipt) =>
                  sendChildReceipt(input.identity, target.org, {
                    ...receipt,
                    tag: childReceiptTag(receiptKey, receipt),
                  })
              : undefined,
          current: Effect.gen(function* () {
            if (!(yield* current)) return false
            const lineage = yield* state.lineage(sessionID)
            if (
              !lineage ||
              lineage.length !== accepted.ancestors.length ||
              lineage.some(
                (source, index) =>
                  source.sessionID !== accepted.ancestors[index]?.sessionID ||
                  source.fork !== accepted.ancestors[index]?.fork,
              )
            )
              return false
            if (!last)
              return (
                accepted.delegated !== undefined &&
                (yield* delegatedInputs(database.db, input.envelope)).includes(accepted.delegated)
              )
            return (yield* admissions(sessionID)).some(
              (item) =>
                item.origin === "interactive" && item.sequence === last.sequence && item.messageID === last.messageID,
            )
          }),
        })
        yield* Effect.logDebug("Jolli course egress response recorded", {
          mode: policy.mode,
          matchesBundledRules: policy.rules === JolliEgressRuleStore.bundled()?.revision,
        })
      }),
      completed: (envelope) =>
        Effect.sync(() => {
          if (envelope.kind === "primary" && here(envelope.session)) steps.complete(envelope)
        }),
      finished: (envelope) =>
        Effect.sync(() => {
          if (here(envelope.session)) steps.close(envelope)
        }),
      forStep: Effect.fn("JolliCourseEgress.forStep")(function* (envelope) {
        const receipt = yield* currentReceipt(envelope)
        if (receipt) return { binding: receipt.binding, through: receipt.through }
      }),
      scanForTool: Effect.fn("JolliCourseEgress.scanForTool")(function* (input, payload) {
        const envelope = yield* toolStep(input)
        if (!envelope) return
        const receipt = yield* currentReceipt(envelope)
        if (!receipt) return { type: "unchecked" }
        // The session lookup and both rule downloads share the longest existing single lookup budget. Sharing it never
        // starves the built-in check of its table, so it keeps no floor of its own: a step with the header reads its
        // mode from the header, and its table resolves before any device set download; a step without the header has
        // no table at all (`rules` is ""), so the built-in check is unchecked whatever the budget. An unchecked call
        // still sends nothing: Code Mode HTTP is denied without a signed child receipt, and every other course outlet
        // (shell, webfetch, websearch) is refused by the session gate whatever this check says.
        const deadline = (yield* Clock.currentTimeNanos) + Duration.toNanosUnsafe(Duration.seconds(8))
        const wait: GatewayWait = (lookup, unavailable) =>
          Effect.flatMap(Clock.currentTimeNanos, (now) =>
            now >= deadline
              ? Effect.succeed(unavailable)
              : lookup.pipe(
                  Effect.timeoutOrElse({
                    duration: Duration.nanos(deadline - now),
                    orElse: () => Effect.succeed(unavailable),
                  }),
                ),
          )
        // A headerless step's mode is the session lookup's; it has no table to authorize a call by.
        const mode = yield* wait(egressMode(receipt.binding), "unknown")
        // Both checks read the step's table: one lookup, and its wait, serves them both.
        const ensureRules = receipt.ensureRules && (yield* Effect.cached(wait(receipt.ensureRules, "unavailable")))
        // The institution's data rules apply under every mode, before the built-in check.
        const ruled = yield* dataRules(envelope, receipt, payload, mode, ensureRules, wait)
        if (ruled && ruled.type !== "unchecked") return ruled
        const checked = yield* builtIn(envelope, receipt, payload, mode, ensureRules)
        if (!ruled) return checked
        // Data rules that could not be checked never skip the built-in check: a protected secret still closes the
        // outlets (or is refused). Short of that the call stays unchecked for the data rules' reason, so a Code Mode
        // request the device set could not clear is still refused, as it would not be after a shadow match.
        const strict =
          checked.type === "closure-recorded" || checked.type === "closed" || checked.type === "matched-incomplete"
        return strict ? checked : ruled
      }),
      authorizeOutlet: Effect.fn("JolliCourseEgress.authorizeOutlet")(function* (input) {
        const deny = { effect: "mandatory-deny" as const, message: "无法核验本次课程联网请求。" }
        const closed = { effect: "mandatory-deny" as const, message: "课程联网已闭锁，等待新的学生输入获网关接纳。" }
        const execution = input.execution
        if (execution?.type !== "fetch" || !execution.codeModeHTTP || input.source?.type !== "tool") return deny
        const target = URL.parse(execution.url)
        if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) return deny
        const check = { ...input, executionType: execution.type }
        const envelope = yield* toolStep(check)
        const parentCallId = input.source.id
        if (!envelope || !parentCallId || !/^[!-~]{1,256}$/.test(parentCallId)) return deny
        const receipt = yield* currentReceipt(envelope)
        if (!receipt?.reportChild) return deny
        const payload = outletPayload(input)
        const result = yield* service.scanForTool(check, payload)
        const mode = receipt.binding.mode
        const kind = yield* Effect.gen(function* (): Effect.fn.Return<ChildReceipt["kind"]> {
          if (result?.type === "closure-recorded") return "refused"
          if (result?.type === "closed" || (yield* isClosed(envelope, receipt))) return "closed"
          if (!payload || payload.incomplete) return "unchecked"
          if (mode === "shadow" && result?.type === "matched") return "shadow_match"
          if (result?.type === "no-match-in-request" || result?.type === "off") return "allowed"
          return "unchecked"
        })
        const sent = yield* reportChild(envelope, receipt, parentCallId, "fetch", kind)
        if (!sent || steps.of(envelope) !== receipt || !(yield* receipt.current)) return deny
        if (kind === "refused" && result?.blocked) return { effect: "mandatory-deny", message: result.blocked }
        if (kind === "closed" || kind === "refused") return closed
        if (kind === "unchecked") return deny
        if (yield* isClosed(envelope, receipt)) return closed
        return { effect: "allow" }
      }),
      reportBlockedShell: Effect.fn("JolliCourseEgress.reportBlockedShell")(function* (input, parent, result) {
        if (!(yield* enabled)) return
        const envelope = yield* toolStep(input)
        if (!envelope) return
        const receipt = yield* currentReceipt(envelope)
        if (!receipt) return
        const kind =
          result?.type === "closed" ? "closed" : result?.type === "closure-recorded" ? "refused" : "unchecked"
        yield* reportChild(envelope, receipt, parent, "shell", kind)
      }),
    }
    return Service.of(service)
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    Flag.node,
    Location.node,
    SessionStore.node,
    JolliAuth.node,
    JolliHost.node,
    JolliCourseOwner.node,
    JolliEgressState.node,
    JolliEgressSteps.node,
  ],
})
