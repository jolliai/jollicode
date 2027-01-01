export * as JolliCourseEgress from "./course-egress.js"

import { reportOf, type RefusalKind } from "@opencode/jolli/egress-report"
import { refusalTag, refusalText } from "./egress-marker.js"
import type { CourseBinding } from "@opencode/jolli/binding"
import { blockedText, prepareRuleCheck } from "@opencode/jolli/egress-data-rules"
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
import { SessionHistory } from "../../session/history.js"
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
  scanDelegated,
  scanSources,
  type Evidence,
  type Payload,
  type Scan,
} from "./course-egress-evidence.js"
import { delegatedEvidence, priorEvidence } from "./course-egress-history.js"
import { returnedEvidence, type ReportInput } from "./course-egress-return.js"
import { alreadyWritten } from "./course-egress-written.js"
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
  readonly accepted: (response: AcceptedResponse) => Effect.Effect<SessionAdmission.Delegation["watermarks"]>
  /** Keep report references for completed answers and retire the signing key on every exit. */
  readonly finished: (envelope: SessionRequestEnvelope, completed: boolean) => Effect.Effect<void>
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
  readonly direct?: boolean
  readonly executionType?: PermissionConstraints.Execution["type"]
}

interface ScanResult {
  readonly type: Scan | "off" | "closed" | "closure-recorded"
  readonly mode?: "off" | "shadow" | "enforce"
  /** The refusal text of a call that carried a match for one of the institution's data rules. */
  readonly blocked?: string
  /** Why the step's data rules left the call unchecked: no grant, no device set, or one that is not the set named. */
  readonly reason?: "data-rule-match" | "data-rule-grant" | "data-rule-unavailable" | "data-rule-rejected"
  /** The call could carry something the model saw in a PDF or image a tool returned. */
  readonly media?: true
  /** A retained script prompt prevents verification even if the student supplies the exact request. */
  readonly sharedScript?: true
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
      if (
        egress.authorizeOutlet &&
        egress.enabled &&
        (yield* egress.enabled) &&
        (outlets.has(input.action) || input.execution?.type === "shell") &&
        !(input.execution && "codeModeParent" in input.execution && input.execution.codeModeParent)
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
    const enabled = Effect.gen(function* () {
      return (
        (yield* flags.enabled("jolli_login")) &&
        (yield* flags.enabled("jolli_session")) &&
        (yield* flags.enabled("jolli_course_egress"))
      )
    })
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
            if (receipt.through === 0) return (yield* refuse) ?? "unchecked"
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
      if (!rules) return { type: "unchecked", mode, reason: "data-rule-unavailable" }
      const texts = Result.try(() => dataRuleTexts(payload, rules))
      if (Result.isFailure(texts)) return { type: "unchecked", mode, reason: "data-rule-unavailable" }
      // A shell command the engine cannot read is never refused for a data rule, as at the gateway, which records it.
      if (texts.success === "not-outlet" || texts.success === "unreadable") return
      if (yield* isClosed(envelope, receipt)) return { type: "closed", mode }
      if (texts.success === "unchecked" || org === "unknown")
        return { type: "unchecked", mode, reason: "data-rule-unavailable" }
      if (org.grant === undefined || !receipt.deviceSet) return { type: "unchecked", mode, reason: "data-rule-grant" }
      const set = yield* wait(receipt.deviceSet(org.revision, org.grant), "unavailable")
      if (set === "unavailable") return { type: "unchecked", mode, reason: "data-rule-unavailable" }
      if (set === "rejected") return { type: "unchecked", mode, reason: "data-rule-rejected" }
      const matched = texts.success
      const prior = receipt.history && (yield* receipt.history)
      const hit = Result.try(() => {
        const check =
          ruleChecks.get(receipt) ?? prepareRuleCheck([...(receipt.students ?? []), ...(prior?.student ?? [])])
        if (!receipt.history || prior) ruleChecks.set(receipt, check)
        return check(set, matched)
      })
      if (Result.isFailure(hit)) return { type: "unchecked", mode, reason: "data-rule-unavailable" }
      if (!hit.success) return
      const type = yield* closeOutlets(envelope, receipt, Effect.succeed(undefined))
      if (type !== "closure-recorded") return { type, mode, reason: "data-rule-match" }
      return { type, mode, blocked: blockedText(set.institution, hit.success.title) }
    })

    // Cache only within this accepted step. Every payload still gets its own match and closure checks.
    const ruleChecks = new WeakMap<JolliEgressSteps.Receipt, ReturnType<typeof prepareRuleCheck>>()
    const scans = new WeakMap<JolliEgressSteps.Receipt, ReturnType<typeof scanSources>>()
    const stepSources = Effect.fnUntraced(function* (
      envelope: SessionRequestEnvelope,
      receipt: JolliEgressSteps.Receipt,
      rules: JolliEgressRuleStore.CurrentRules,
    ) {
      const evidence = receipt.evidence
      if (!evidence) return
      const cached = scans.get(receipt)
      if (cached) {
        if (
          receipt.checkpointID &&
          !(yield* SessionHistory.completedCheckpointSeq(database.db, envelope.session.id, receipt.checkpointID))
        )
          return
        return cached
      }
      const prior = receipt.history && (yield* receipt.history)
      const needsReturns =
        evidence.sources.some(isSubagentReport) ||
        evidence.executions?.length ||
        prior?.reports.length ||
        prior?.executions.length
      const returned =
        needsReturns && receipt.course
          ? yield* returnedEvidence({
              db: database.db,
              store,
              envelope,
              steps,
              course: receipt.course,
              evidence,
              history: prior?.reports,
              executions: prior?.executions,
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterruptsOnly(cause),
                () => Effect.succeed(undefined),
              ),
              Effect.orDie,
            )
          : undefined
      const checked = scanSources(
        {
          student: prior ? [...evidence.student, ...prior.student] : evidence.student,
          sources: prior ? [...evidence.sources, ...prior.sources] : evidence.sources,
          // Subagent reports without a verified return already count as incomplete.
          untraced: evidence.untraced || (!!needsReturns && !returned),
          media: evidence.media || prior?.media,
          removedMedia: evidence.removedMedia,
          web: prior ? [...(evidence.web ?? []), ...prior.web] : evidence.web,
          incomplete:
            evidence.incomplete ||
            prior?.incomplete === true ||
            (receipt.history !== undefined && !prior) ||
            (evidence.checkpoint === true && !receipt.checkpointID),
          returned,
        },
        rules,
      )
      if (!receipt.history || prior) scans.set(receipt, checked)
      return checked
    })

    /** The step's sources with what sessions sharing the project's files have read so far, reported or not. */
    const shared = new WeakMap<ReturnType<typeof scanSources>, ReturnType<typeof scanSources>>()
    const sharedSources = Effect.fnUntraced(function* (
      envelope: SessionRequestEnvelope,
      receipt: JolliEgressSteps.Receipt,
      rules: JolliEgressRuleStore.CurrentRules,
      sources: ReturnType<typeof scanSources>,
    ) {
      const cached = shared.get(sources)
      if (cached) return cached
      const delegated = yield* delegatedEvidence(
        database.db,
        [envelope.session.id, ...receipt.ancestors.map((ancestor) => ancestor.sessionID)],
        receipt.ancestors.flatMap((ancestor) => (ancestor.fork ? [ancestor.sessionID] : [])),
        receipt.evidence?.prompt,
      ).pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.succeed(undefined),
        ),
        Effect.orDie,
      )
      // A failed history read cannot invalidate a match in this request's own declarations.
      if (!delegated)
        return scanDelegated(
          sources,
          [{ student: [], sources: receipt.evidence?.prompt?.sources ?? [], incomplete: true }],
          rules,
        )
      const checked = { ...scanDelegated(sources, delegated.children, rules), sharedScript: delegated.sharedScript }
      shared.set(sources, checked)
      return checked
    })

    /** The built-in check of a call against the step's student evidence; only `enforce` closes the outlets. */
    const builtIn = Effect.fnUntraced(function* (
      envelope: SessionRequestEnvelope,
      receipt: JolliEgressSteps.Receipt,
      payload: Payload | undefined,
      mode: EgressMode,
      ensureRules: JolliEgressSteps.Receipt["ensureRules"],
      direct = false,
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
      // Code Mode HTTP in a main session with neither a fork, a parent nor a checkpoint was open before this guard opened
      // the direct tools. What the request does not show, such as a lost script's source or a file only a subagent
      // read, must refuse the outlets that were closed, without closing this one.
      const open = !direct && !receipt.ancestors.length && !receipt.checkpointID
      const visible = payload && (yield* stepSources(envelope, receipt, rules))
      const sources = visible && !open ? yield* sharedSources(envelope, receipt, rules, visible) : visible
      if (
        (!open ||
          receipt.history ||
          receipt.evidence?.executions?.length ||
          receipt.evidence?.sources.some(isSubagentReport)) &&
        (!(yield* receipt.current) || steps.of(envelope) !== receipt)
      )
        return { type: "unchecked" }
      const found = scan(sources, payload, rules, open)
      // No text can show what a PDF or image told the model, so finding nothing in a call that it wrote proves nothing.
      const media =
        (found === "no-match-in-request" ||
          found === "matched" ||
          // Making the command readable would not help: it is refused either way.
          (found === "unchecked" && payload?.tool === "bash")) &&
        !!payload &&
        !!sources &&
        (sources.media || (!open && sources.absentMedia)) &&
        !alreadyWritten(payload, sources.written)
      // A match still counts. In shadow, media can independently refuse Code Mode HTTP, so retain
      // the script reason for its message even when the text matched.
      const sharedScript = (media || found === "no-match-in-request") && sources?.sharedScript
      const type = (media || sharedScript) && found === "no-match-in-request" ? "unchecked" : found
      const reason = { ...(media && { media }), ...(sharedScript && { sharedScript }) }
      if (mode !== "enforce" || type === "not-outlet") return { type, mode, ...reason }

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
      return { type: outcome, mode, ...(outcome === "unchecked" && reason) }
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
        if (!(yield* enabled)) return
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
          if (!(yield* input.live) || !(yield* enabled)) return false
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
              // The child's own student input and the parent's delegation attest to different histories.
              const delegated = (yield* delegatedInputs(database.db, input.envelope)).at(-1)
              if (!last && !delegated) return
              const lineage = yield* state.lineage(sessionID)
              if (!lineage) return
              const delegation =
                delegated &&
                (yield* SessionAdmission.delegations(database.db, sessionID)).find(
                  (item) => item.sequence === delegated.sequence && item.messageID === delegated.messageID,
                )
              const ancestors = yield* JolliEgressState.visibleAncestors(
                database.db,
                sessionID,
                lineage,
                last?.sequence,
                delegation?.proof.watermarks,
              )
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
        const reportRefusal = host.reportRefusal
        const parents = accepted.ancestors.flatMap((source, index) =>
          source.fork
            ? []
            : [
                {
                  sessionID: source.sessionID,
                  childID: accepted.ancestors[index - 1]?.sessionID ?? sessionID,
                  through: source.studentThrough ?? source.through,
                },
              ],
        )
        const history =
          input.checkpointID || parents.length
            ? yield* Effect.cached(
                priorEvidence(database.db, sessionID, input.checkpointID, parents).pipe(
                  Effect.catchCauseIf(
                    (cause) => !Cause.hasInterruptsOnly(cause),
                    () => Effect.succeed(undefined),
                  ),
                  Effect.orDie,
                ),
              )
            : undefined
        steps.bind(input.envelope, {
          history,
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
          reportRefusal: reportRefusal ? (body) => reportRefusal(input.identity, target.org, body) : undefined,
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
            if (
              accepted.delegated &&
              !(yield* delegatedInputs(database.db, input.envelope)).includes(accepted.delegated)
            )
              return false
            if (!last) return true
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
        return [
          { sessionID, through: last?.sequence ?? 0 },
          ...accepted.ancestors.map(({ fork: _, ...watermark }) => watermark),
        ]
      }),
      finished: (envelope, completed) =>
        Effect.sync(() => {
          if (!here(envelope.session)) return
          if (completed && envelope.kind === "primary" && envelope.session.parentID) steps.complete(envelope)
          steps.close(envelope)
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
        // no table at all (`rules` is ""), so the built-in check is unchecked whatever the budget.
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
        if (input.direct) {
          if (input.executionType === "shell") {
            const ensured = ensureRules ? yield* ensureRules : "unavailable"
            const rules =
              ensured !== "unavailable" && ensured.revision === receipt.binding.rules
                ? ensured
                : JolliEgressRuleStore.bundled()
            if (rules && dataRuleTexts(payload, rules) === "not-outlet") return { type: "not-outlet" }
          }
          if (yield* isClosed(envelope, receipt)) return { type: "closed" }
        }
        // The institution's data rules apply under every mode, before the built-in check.
        const ruled = yield* dataRules(envelope, receipt, payload, mode, ensureRules, wait)
        if (ruled && (input.direct || ruled.type !== "unchecked" || ruled.reason === "data-rule-match")) return ruled
        const checked = yield* builtIn(envelope, receipt, payload, mode, ensureRules, input.direct)
        if (!ruled) return checked
        // Data rules that could not be checked never skip the built-in check: a protected secret still closes the
        // outlets (or is refused). Short of that the call stays unchecked for the data rules' reason, so a Code Mode
        // request the device set could not clear is still refused, as it would not be after a shadow match.
        const strict =
          checked.type === "closure-recorded" || checked.type === "closed" || checked.type === "matched-incomplete"
        return strict ? checked : ruled
      }),
      authorizeOutlet: Effect.fn("JolliCourseEgress.authorizeOutlet")(function* (input) {
        const deny = {
          effect: "mandatory-deny" as const,
          message: "This call could not be checked for protected content, so it was not run.",
        }
        // A new session helps when this one's evidence is incomplete, not when the rules could not be loaded.
        const restart = (result?: ScanResult) =>
          result?.mode && !result.reason
            ? " If simple calls keep being refused here, the student can continue in a new session."
            : ""
        const script =
          "A related session keeps a task that a script gave to a subagent, and what the script read cannot be checked. Another address or search text will not lift this restriction."
        const unread =
          "This session, or a related subagent or parent session, has read a PDF or image whose content cannot be checked."
        const unreadFetch = `${unread} For now, only a GET without custom headers or a body may be sent, to an address that already appears in the student's messages or in web search results. To open another one, ask the student to write the full address, starting with http:// or https://, on its own line.`
        const closed = {
          effect: "mandatory-deny" as const,
          message:
            "Network access in this course session is closed until the student sends a new message and the gateway accepts it.",
        }
        const execution = input.execution
        if (!execution || input.source?.type !== "tool") return deny
        if (
          (execution.type === "shell" ||
            execution.type === "websearch" ||
            (execution.type === "fetch" && !execution.codeModeHTTP)) &&
          outlets.has(input.action)
        ) {
          const source = input.source
          const check = { ...input, executionType: execution.type, direct: true }
          const envelope = yield* toolStep(check)
          const receipt = envelope && (yield* currentReceipt(envelope))
          const payload = outletPayload(input)
          const refuse = Effect.fnUntraced(function* (kind: RefusalKind, body: string) {
            const requestId = receipt?.binding.requestId
            JolliEgressSteps.record(envelope, source.id, "refused", kind)
            const found =
              requestId && envelope?.assistantMessageID
                ? yield* store.messageWithRefs(envelope.assistantMessageID)
                : undefined
            const index =
              found?.sessionID === input.sessionID && found.message.type === "assistant"
                ? found.message.content
                    .filter((part) => part.type === "tool" && part.name === input.action)
                    .findIndex((part) => part.type === "tool" && part.id === source.id)
                : -1
            const id = requestId && index >= 0 ? { requestId, toolName: input.action, toolIndex: index } : undefined
            const tag = id && receipt?.binding.key ? refusalTag(receipt.binding.key, id) : undefined
            if (id && receipt?.reportRefusal) {
              const report = reportOf({
                ...id,
                kind,
                conversationId: input.sessionID,
                revision: receipt.binding.rules,
                outboundLength: payload?.parts.join("").length,
              })
              if (report) yield* receipt.reportRefusal(report)
            }
            return { effect: "mandatory-deny" as const, message: refusalText(kind, tag, body) }
          })
          if (execution.codeModeParent) {
            if (execution.type === "shell")
              yield* service.reportBlockedShell(check, execution.codeModeParent, undefined)
            return deny
          }
          if (!receipt || !envelope || receipt.binding.mode === "unknown") {
            const rules = JolliEgressRuleStore.bundled()
            if (execution.type === "shell" && rules && dataRuleTexts(payload, rules) === "not-outlet") {
              JolliEgressSteps.record(envelope, source.id, "not_outlet")
              return { effect: "allow" as const }
            }
            return yield* refuse("unchecked", deny.message)
          }
          const result = yield* service.scanForTool(check, payload)
          if (!result || steps.of(envelope) !== receipt || !(yield* receipt.current))
            return yield* refuse("unchecked", deny.message)
          if (result.type === "not-outlet") {
            JolliEgressSteps.record(envelope, source.id, "not_outlet")
            return { effect: "allow" as const }
          }
          if (result.blocked || result.reason === "data-rule-match")
            return yield* refuse("refused", result.blocked ?? "A course data protection rule refused this call.")
          if (result.type === "closure-recorded")
            return yield* refuse("refused", `This call carries protected content, so it was not run. ${closed.message}`)
          if (result.type === "closed" || (yield* isClosed(envelope, receipt)))
            return yield* refuse("closed", closed.message)
          if (result.type === "unchecked" && receipt.binding.mode === "enforce" && result.sharedScript)
            return yield* refuse("unchecked", script + restart(result))
          if (result.type === "unchecked" && (result.reason || receipt.binding.mode === "enforce"))
            return yield* refuse(
              "unchecked",
              result.media
                ? execution.type === "shell"
                  ? `${unread} For now, most terminal commands are refused, such as ls, mkdir and date. Use read, grep or glob to read files, and webfetch to open an address.`
                  : execution.type === "websearch"
                    ? `${unread} Ask the student to write the whole query on its own line, with at least two characters other than spaces. Search for it with the same capitalization and spacing.`
                    : unreadFetch
                : (execution.type === "shell"
                    ? "This command could not be checked, so it was not run. Use a simple command and set its directory with workdir. If a simple command is refused too, do not retry it. Use read, grep or glob to read files."
                    : deny.message) + restart(result),
            )
          if (receipt.binding.mode === "enforce" && (result.type === "matched-incomplete" || result.type === "matched"))
            return yield* refuse("refused", "This call carries protected content, so it was not run.")
          JolliEgressSteps.record(
            envelope,
            source.id,
            result.type === "off"
              ? "off"
              : result.type === "unchecked"
                ? "incomplete"
                : result.type === "matched" || result.type === "matched-incomplete"
                  ? "shadow"
                  : "allowed",
          )
          return { effect: "allow" as const }
        }
        if (execution.type !== "fetch" || !execution.codeModeHTTP) return deny
        const target = URL.parse(execution.url)
        if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) return deny
        const check = { ...input, executionType: execution.type }
        const envelope = yield* toolStep(check)
        const parentCallId = input.source.id
        if (!envelope || !parentCallId || !/^[!-~]{1,256}$/.test(parentCallId)) return deny
        const receipt = yield* currentReceipt(envelope)
        if (!receipt?.reportChild || receipt.binding.mode === "unknown") return deny
        const payload = outletPayload(input)
        const result = yield* service.scanForTool(check, payload)
        const mode = receipt.binding.mode
        const kind = yield* Effect.gen(function* (): Effect.fn.Return<ChildReceipt["kind"]> {
          if (result?.type === "closure-recorded") return "refused"
          if (result?.type === "closed" || (yield* isClosed(envelope, receipt))) return "closed"
          if (!payload || payload.incomplete || result?.media) return "unchecked"
          if (mode === "shadow" && result?.type === "matched") return "shadow_match"
          if (result?.type === "no-match-in-request" || result?.type === "off") return "allowed"
          return "unchecked"
        })
        const sent = yield* reportChild(envelope, receipt, parentCallId, "fetch", kind)
        if (!sent || steps.of(envelope) !== receipt || !(yield* receipt.current)) return deny
        if (kind === "refused" && result?.blocked) return { effect: "mandatory-deny", message: result.blocked }
        if (kind === "closed" || kind === "refused") return closed
        if (kind === "unchecked" && result?.sharedScript) return { ...deny, message: script + restart(result) }
        if (kind === "unchecked")
          return { ...deny, message: result?.media ? unreadFetch : deny.message + restart(result) }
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
