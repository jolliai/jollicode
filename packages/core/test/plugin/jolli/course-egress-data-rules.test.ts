import { publishAnswer, publishSummary, shown } from "./prompt-fixture.js"
import { expect } from "bun:test"
import { Message } from "@opencode/ai/effect"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Database } from "@opencode/core/database/database"
import { Instructions } from "@opencode/core/instructions/index"
import { Flag } from "@opencode/core/flag"
import { Isolation } from "@opencode/core/isolation"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionConstraints } from "@opencode/core/permission/constraints"
import { JolliAuth } from "@opencode/core/plugin/jolli/auth"
import { JolliCourseEgress } from "@opencode/core/plugin/jolli/course-egress"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import { JolliEgressRuleStore } from "@opencode/core/plugin/jolli/egress-rule-store"
import { JolliEgressState } from "@opencode/core/plugin/jolli/egress-state"
import { JolliEgressSteps } from "@opencode/core/plugin/jolli/egress-step"
import { JolliHost } from "@opencode/core/plugin/jolli/host"
import { Session } from "@opencode/core/session"
import { SessionAdmission } from "@opencode/core/session/admission"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInbox } from "@opencode/core/session/inbox"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { SessionRequestContext } from "@opencode/core/session/request-context"
import { Credential } from "@opencode/core/credential"
import { Tool } from "@opencode/core/tool"
import { Skill } from "@opencode/schema/skill"
import { execute } from "@opencode/core/tool/runtime"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Schema, type Duration } from "effect"
import { TestClock } from "effect/testing"
import { and, eq, sql } from "drizzle-orm"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import type { Evidence, Execution } from "../../../src/plugin/jolli/course-egress-evidence.js"
import { JolliSessionRevertedTable, JolliSessionTrackedTable } from "../../../src/plugin/jolli/sql.js"
import { InstructionBlobTable, SessionAdmissionTable, SessionMessageTable } from "../../../src/session/sql.js"
import { SessionStored } from "../../../src/session/stored.js"
import { outletPayload } from "../../../src/plugin/jolli/course-egress-evidence.js"
import { historyEvidence } from "../../../src/plugin/jolli/course-egress-history.js"
import {
  pendingSummary,
  promptEvidence,
  PromptAttempt,
  recordPrompt,
} from "../../../src/plugin/jolli/course-egress-prompt.js"
import { compileDeviceSet } from "../../../src/plugin/jolli/egress-data-rules.js"
import type { DeviceSetOutcome, SessionMode } from "../../../src/plugin/jolli/egress-rule-store.js"
import type { AccountIdentity, ManagedGatewayAuth } from "../../../src/plugin/jolli/gateway-auth.js"
import { testEffect } from "../../lib/effect.js"
import { permissionService } from "../../lib/permission.js"
import { WebFetchTool } from "@opencode/core/tool/plugin/webfetch"
import { executeTool, registerToolPlugin, noToolCalls } from "../../lib/tool.js"
import { makePluginTestLayer } from "../fixture.js"

const it = testEffect(makePluginTestLayer("native", undefined, [Isolation.node.replace(Isolation.testLayer(true))]))

const binding = { courseId: "shared:math:7", assistantId: "shared:math:8" }
const identity: AccountIdentity = {
  cacheIdentity: "fixture-account",
  generation: "fixture-generation",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  connection: { type: "credential", id: Credential.ID.make("cred_test"), label: "Student", method: "oauth" },
  source: "stored",
}
const authenticated = {
  identity,
  request: { origin: "https://school.jolli.ai", token: "fixture-token", identity: identity.cacheIdentity },
}
const auth: ManagedGatewayAuth = {
  current: () => Effect.succeed(identity),
  request: () => Effect.succeed(authenticated),
  localRequest: () => Effect.succeed(authenticated),
  assertCurrent: () => Effect.void,
  refused: () => Effect.succeed(undefined),
}

const deviceRevision = "803f3cffbbab0fad"
const studentID = {
  id: 7,
  title: "Student ID",
  countsTypedText: false,
  match: { kind: "pattern" as const, pattern: "N#######" },
}
const falcon = {
  id: 9,
  title: "Project Falcon",
  countsTypedText: true,
  match: { kind: "phrases" as const, phrases: [["project", "falcon"]] },
}
const deviceSet = compileDeviceSet(deviceRevision, {
  schemaVersion: 1,
  rules: [studentID, falcon],
  institution: "Northfield",
})
const blocked = 'Blocked: this call carried a match for Northfield\'s rule "Student ID".'
const key = Buffer.alloc(32, 1).toString("base64url")

interface Fixture {
  readonly deviceSet?: DeviceSetOutcome
  readonly deviceDelay?: Duration.Input
  readonly rulesDelay?: Duration.Input
  readonly session?: SessionMode
  readonly sessionDelay?: Duration.Input
  readonly held?: string
  /** The gateway's rule table, when it is not the bundled one. */
  readonly rules?: JolliEgressRuleStore.CurrentRules
  readonly disabled?: Flag.Key
}

/** The course egress service over the real session tables, with a host that serves the fixture's rules. */
const setup = Effect.fnUntraced(function* (fixture: Fixture = {}) {
  const host = yield* JolliHost.Service
  const database = yield* Database.Service
  const rules = fixture.rules ?? JolliEgressRuleStore.bundled()
  if (!rules) return yield* Effect.die("Expected the bundled rule table")
  const calls = {
    deviceSets: [] as Array<{ readonly revision: string; readonly grant: string; readonly session: unknown }>,
    sessions: [] as Array<unknown>,
    receipts: [] as Array<{ readonly kind: string }>,
    rules: 0,
  }
  const steps = Context.get(yield* Layer.build(LayerNode.compile(JolliEgressSteps.node)), JolliEgressSteps.Service)
  const state = JolliEgressState.make(database)
  const egress = yield* JolliCourseEgress.Service.pipe(
    Effect.provide(JolliCourseEgress.layer, { local: true }),
    Effect.provideService(JolliEgressState.Service, state),
    Effect.provideService(JolliEgressSteps.Service, steps),
    Effect.provideService(Flag.Service, {
      ...(yield* Flag.Service),
      enabled: (key) => Effect.succeed(key !== fixture.disabled),
    }),
    Effect.provideService(JolliHost.Service, {
      ...host,
      ensureEgressRules: () =>
        Effect.sync(() => {
          calls.rules += 1
          return rules
        }).pipe(Effect.delay(fixture.rulesDelay ?? 0)),
      egressDeviceSet: (_identity, _org, input) =>
        Effect.gen(function* () {
          calls.deviceSets.push(input)
          yield* Effect.sleep(fixture.deviceDelay ?? 0)
          return fixture.deviceSet ?? deviceSet
        }),
      heldEgressOrg: () => Effect.succeed(fixture.held ?? "none"),
      readEgressSession: (_identity, _org, session) =>
        Effect.sync(() => {
          calls.sessions.push(session)
          return fixture.session
        }).pipe(Effect.delay(fixture.sessionDelay ?? 0)),
      supportsChildReceipts: () => Effect.succeed(true),
      sendChildReceipt: (_identity, _org, receipt) =>
        Effect.sync(() => {
          calls.receipts.push(receipt)
          return true
        }),
    }),
    Effect.provideService(JolliAuth.Service, {
      ...auth,
      current: () => Effect.succeed(identity),
      refresh: Effect.succeed,
    }),
  )
  return { egress, state, steps, calls, rules }
})

type Egress = Effect.Success<ReturnType<typeof setup>>["egress"]

/**
 * A course session whose student typed `text`, and the gateway's acceptance of its step with `header`; `sources` are
 * the texts the step sent the model besides the student's, for the built-in check.
 */
const acceptStep = Effect.fnUntraced(function* (
  egress: Egress,
  header: string | undefined,
  text = "Find my course notes",
  sources: string[] = [],
  previous?: Session.Info,
  executions?: ReadonlyArray<Execution>,
  more?: Partial<Pick<Evidence, "student" | "media" | "removedMedia" | "web">>,
  checkpointID?: SessionMessage.ID,
) {
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const owners = yield* JolliCourseOwner.Service
  const location = yield* Location.Service
  const session =
    previous ?? (yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: binding } }))
  const id = SessionMessage.ID.create()
  yield* SessionAdmission.withOrigin(
    "interactive",
    id,
    inbox.admit({ sessionID: session.id, id, item: { type: "user", payload: { text }, delivery: "steer" } }),
  )
  yield* inbox.promote(session.id, "input")
  const admitted = (yield* SessionAdmission.snapshot(session.id)).find((item) => item.messageID === id)
  if (!admitted) return yield* Effect.die("Expected the student's admission")
  expect(yield* owners.allows(session.id, identity, true)).toBe(true)
  const envelope: SessionRequestEnvelope = {
    requestID: `request-${session.id}`,
    kind: "primary",
    step: 0,
    attempt: 1,
    assistantMessageID: SessionMessage.ID.create(),
    session: { id: session.id, parentID: session.parentID, location: session.location, metadata: session.metadata },
    sources: [{ messageID: id, role: "user", texts: [text], origin: "interactive", sequence: admitted.sequence }],
  }
  const watermarks = yield* egress.accepted({
    envelope,
    identity,
    course: binding,
    gatewayRequestID: "attempt:0",
    header,
    evidence: { student: [text], sources, incomplete: false, executions, ...more },
    checkpointID,
    live: Effect.succeed(true),
    childReceipts: true,
  })
  return { envelope, session, through: admitted.sequence, watermarks }
})

const header = (mode: string, org = `; org=${deviceRevision}; org_grant=v1.grant`, rules?: string) =>
  `mode=${mode}; rules=${rules ?? JolliEgressRuleStore.bundled()?.revision}; key=${key}${org}`

const webfetch = (envelope: SessionRequestEnvelope, url: string): PermissionConstraints.Input => ({
  sessionID: envelope.session.id as PermissionConstraints.Input["sessionID"],
  action: "webfetch",
  resources: [url],
  source: { type: "tool", messageID: envelope.assistantMessageID!, id: Tool.CallID.make("call_outlet") },
})

const shell = (
  envelope: SessionRequestEnvelope,
  command: string,
  program = "/bin/bash",
  workdir?: string,
): PermissionConstraints.Input => ({
  sessionID: envelope.session.id as PermissionConstraints.Input["sessionID"],
  action: "shell",
  resources: [command],
  source: { type: "tool", messageID: envelope.assistantMessageID!, id: Tool.CallID.make("call_shell") },
  execution: { type: "shell", command, program, workdir },
})

const scan = (egress: Egress, envelope: SessionRequestEnvelope, input: PermissionConstraints.Input) =>
  egress
    .scanForTool({ ...input, executionType: input.execution?.type }, outletPayload(input))
    .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))

it.effect("shares one gateway wait budget between the step's rules and its device set", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ rulesDelay: "7 seconds", deviceDelay: "5 seconds" })
    const step = yield* acceptStep(fixture.egress, header("off"))
    const finished = yield* Deferred.make<void>()
    const checking = yield* scan(fixture.egress, step.envelope, webfetch(step.envelope, "https://example.test")).pipe(
      Effect.tap(() => Deferred.succeed(finished, undefined)),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* TestClock.adjust("7999 millis")
    expect(fixture.calls.rules).toBe(1)
    expect(fixture.calls.deviceSets).toHaveLength(1)
    expect(yield* Deferred.isDone(finished)).toBe(false)
    yield* TestClock.adjust("1 millis")
    expect(yield* Deferred.isDone(finished)).toBe(true)
    expect(yield* Fiber.join(checking)).toEqual({ type: "unchecked", mode: "off", reason: "data-rule-unavailable" })
  }),
)

it.effect("counts the session lookup against the gateway wait budget when the step has no policy header", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({
      session: { mode: "off", org: { revision: deviceRevision, grant: "v1.grant" } },
      sessionDelay: "4 seconds",
      deviceDelay: "5 seconds",
    })
    const step = yield* acceptStep(fixture.egress, undefined)
    const finished = yield* Deferred.make<void>()
    const checking = yield* scan(fixture.egress, step.envelope, webfetch(step.envelope, "https://example.test")).pipe(
      Effect.tap(() => Deferred.succeed(finished, undefined)),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* TestClock.adjust("7999 millis")
    expect(fixture.calls.sessions).toHaveLength(1)
    expect(fixture.calls.rules).toBe(0)
    expect(fixture.calls.deviceSets).toHaveLength(1)
    expect(yield* Deferred.isDone(finished)).toBe(false)
    yield* TestClock.adjust("1 millis")
    expect(yield* Deferred.isDone(finished)).toBe(true)
    expect(yield* Fiber.join(checking)).toEqual({ type: "unchecked", mode: "off", reason: "data-rule-unavailable" })
  }),
)

it.effect("checks the institution's data rules under off and shadow, and a match closes the outlets", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const off = yield* acceptStep(fixture.egress, header("off"))
    expect((yield* fixture.egress.forStep(off.envelope))?.binding).toMatchObject({
      mode: "off",
      org: { revision: deviceRevision, grant: "v1.grant" },
      orgSession: { session: off.session.id, space: 7, agent: 8 },
    })
    expect(yield* scan(fixture.egress, off.envelope, webfetch(off.envelope, "https://example.test/notes"))).toEqual({
      type: "off",
      mode: "off",
    })
    expect(
      yield* scan(fixture.egress, off.envelope, webfetch(off.envelope, "https://example.test/?q=N4821930")),
    ).toEqual({ type: "closure-recorded", mode: "off", blocked })
    expect((yield* fixture.state.read(off.session.id))?.closed).toBe(off.through)
    // Once closed, every outlet of the turn stays closed.
    expect(yield* scan(fixture.egress, off.envelope, webfetch(off.envelope, "https://example.test/notes"))).toEqual({
      type: "closed",
      mode: "off",
    })
    // Each call the step's set checks downloads it from the host, which holds it; the closed call needs none.
    expect(fixture.calls.deviceSets).toEqual(
      Array(2).fill({
        session: { session: off.session.id, space: 7, agent: 8 },
        revision: deviceRevision,
        grant: "v1.grant",
      }),
    )

    const shadow = yield* acceptStep(fixture.egress, header("shadow"))
    expect(
      yield* scan(fixture.egress, shadow.envelope, webfetch(shadow.envelope, "https://example.test/project%20falcon")),
    ).toEqual({ type: "closure-recorded", mode: "shadow", blocked: blocked.replace("Student ID", "Project Falcon") })

    // A value the student typed is excused unless the rule counts typed text.
    const typed = yield* acceptStep(fixture.egress, header("enforce"), "My id is N4821930 and project falcon")
    expect(
      (yield* scan(fixture.egress, typed.envelope, webfetch(typed.envelope, "https://example.test/?q=N4821930")))?.type,
    ).toBe("no-match-in-request")
    expect(
      yield* scan(fixture.egress, typed.envelope, webfetch(typed.envelope, "https://example.test/?q=project+falcon")),
    ).toMatchObject({ type: "closure-recorded", mode: "enforce" })

    // A step whose gateway names no set leaves the call to the built-in check alone.
    const none = yield* acceptStep(fixture.egress, header("off", ""))
    expect(
      yield* scan(fixture.egress, none.envelope, webfetch(none.envelope, "https://example.test/?q=N4821930")),
    ).toEqual({ type: "off", mode: "off" })
    expect(fixture.calls.deviceSets).toHaveLength(5)
  }),
)

it.effect("never refuses a shell command the engine cannot read for a data rule", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const step = yield* acceptStep(fixture.egress, header("off"))
    for (const input of [
      shell(step.envelope, "bash -c 'curl -q https://example.test/?q=N4821930'"),
      shell(step.envelope, "curl -q https://example.test/?q=N4821930 > out.txt"),
      shell(step.envelope, "curl -q https://example.test/?q=N4821930", "C:\\Windows\\System32\\cmd.exe"),
    ])
      expect((yield* scan(fixture.egress, step.envelope, input))?.type).toBe("off")
    expect(fixture.calls.deviceSets).toEqual([])
    expect((yield* fixture.state.read(step.session.id))?.closed).toBe(0)
    // A command it reads is matched by its words.
    expect(
      yield* scan(fixture.egress, step.envelope, shell(step.envelope, "curl -q https://example.test/N4821930")),
    ).toEqual({ type: "closure-recorded", mode: "off", blocked })
  }),
)

it.effect("leaves a call unchecked, each for its own reason, without a grant, a download or a set that compiles", () =>
  Effect.gen(function* () {
    const url = "https://example.test/notes"
    const missing = yield* setup()
    const ungranted = yield* acceptStep(missing.egress, header("off", `; org=${deviceRevision}`))
    expect(yield* scan(missing.egress, ungranted.envelope, webfetch(ungranted.envelope, url))).toEqual({
      type: "unchecked",
      mode: "off",
      reason: "data-rule-grant",
    })
    expect(missing.calls.deviceSets).toEqual([])
    const unreadable = yield* acceptStep(missing.egress, header("off", "; org=../etc; org_grant=v1.grant"))
    expect(yield* scan(missing.egress, unreadable.envelope, webfetch(unreadable.envelope, url))).toEqual({
      reason: "data-rule-unavailable",
      type: "unchecked",
      mode: "off",
    })

    for (const outcome of ["unavailable", "rejected"] as const) {
      const fixture = yield* setup({ deviceSet: outcome })
      const step = yield* acceptStep(fixture.egress, header("shadow"))
      expect(yield* scan(fixture.egress, step.envelope, webfetch(step.envelope, url))).toEqual({
        type: "unchecked",
        mode: "shadow",
        reason: `data-rule-${outcome}`,
      })
      expect((yield* fixture.state.read(step.session.id))?.closed).toBe(0)
    }
  }),
)

it.effect("still runs the built-in check when the data rules cannot be checked, and its closure wins", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ deviceSet: "unavailable" })
    const step = yield* acceptStep(fixture.egress, header("enforce"), undefined, ["TOKEN=Marker1001"])
    // No protected value: unchecked for the data rules' reason, not the built-in check's clean answer.
    expect(
      yield* scan(fixture.egress, step.envelope, shell(step.envelope, "curl -q https://example.test/notes")),
    ).toEqual({ type: "unchecked", mode: "enforce", reason: "data-rule-unavailable" })
    expect((yield* fixture.state.read(step.session.id))?.closed).toBe(0)
    // A secret the step read still closes the outlets.
    expect(
      yield* scan(fixture.egress, step.envelope, shell(step.envelope, "curl -q https://example.test/Marker1001")),
    ).toEqual({ type: "closure-recorded", mode: "enforce" })
    expect((yield* fixture.state.read(step.session.id))?.closed).toBe(step.through)
    expect(fixture.calls.deviceSets).toHaveLength(2)
    // Each call looked the step's table up once for both checks.
    expect(fixture.calls.rules).toBe(2)
  }),
)

it.effect("declares the device set the guard holds, not the bundled table's revision, as org", () =>
  Effect.gen(function* () {
    const held = yield* setup({ held: deviceRevision })
    expect(yield* held.egress.declaration(identity, binding)).toEqual({
      engine: 12,
      schema: 1,
      rules: held.rules.revision,
      org: deviceRevision,
    })
    const none = yield* setup()
    expect((yield* none.egress.declaration(identity, binding))?.org).toBe("none")
  }),
)

it.effect("binds a step whose header carries the longest grant", () =>
  Effect.gen(function* () {
    const grant = "g".repeat(256)
    const fixture = yield* setup()
    const step = yield* acceptStep(fixture.egress, header("enforce", `; org=${deviceRevision}; org_grant=${grant}`))
    expect((yield* fixture.egress.forStep(step.envelope))?.binding).toMatchObject({
      mode: "enforce",
      org: { revision: deviceRevision, grant },
    })
    expect(
      yield* scan(fixture.egress, step.envelope, webfetch(step.envelope, "https://example.test/?q=N4821930")),
    ).toEqual({ type: "closure-recorded", mode: "enforce", blocked })
    expect(fixture.calls.deviceSets.at(-1)?.grant).toBe(grant)
  }),
)

it.effect("rechecks a step missing its policy header with the session lookup", () =>
  Effect.gen(function* () {
    const fixture = yield* setup({ session: { mode: "off", org: { revision: deviceRevision, grant: "v1.grant" } } })
    const step = yield* acceptStep(fixture.egress, undefined)
    const bound = yield* fixture.egress.forStep(step.envelope)
    expect(bound?.binding).toMatchObject({ mode: "unknown", rules: "", key: undefined, org: "unknown" })
    expect((yield* fixture.state.read(step.session.id))?.seen).toBe(step.through)
    expect(fixture.calls.sessions).toEqual([])
    expect(yield* scan(fixture.egress, step.envelope, webfetch(step.envelope, "https://example.test/notes"))).toEqual({
      type: "off",
      mode: "off",
    })
    expect(fixture.calls.sessions).toEqual([{ session: step.session.id, space: 7, agent: 8 }])
    expect(
      yield* scan(fixture.egress, step.envelope, webfetch(step.envelope, "https://example.test/?q=N4821930")),
    ).toEqual({ type: "closure-recorded", mode: "off", blocked })
    // One lookup serves the whole step.
    expect(fixture.calls.sessions).toHaveLength(1)

    // Without an answer the step's set is unknown, so no outlet can be checked against it.
    const silent = yield* setup()
    const lost = yield* acceptStep(silent.egress, undefined)
    expect(yield* scan(silent.egress, lost.envelope, webfetch(lost.envelope, "https://example.test/notes"))).toEqual({
      reason: "data-rule-unavailable",
      type: "unchecked",
    })

    // With course sessions disabled a headerless step is not bound, so it costs no lookup.
    const release = yield* setup({
      disabled: "jolli_session",
      session: { mode: "off", org: { revision: deviceRevision, grant: "v1.grant" } },
    })
    const unbound = yield* acceptStep(release.egress, undefined)
    expect(yield* release.egress.forStep(unbound.envelope)).toBeUndefined()
    expect((yield* release.state.read(unbound.session.id))?.seen ?? 0).toBe(0)
    expect(
      yield* scan(release.egress, unbound.envelope, webfetch(unbound.envelope, "https://example.test/?q=N4821930")),
    ).toEqual({ type: "unchecked" })
    expect(release.calls.sessions).toEqual([])
    expect(release.calls.deviceSets).toEqual([])
  }),
)

it.live("refuses a Code Mode request carrying an institution's match before it reaches the server", () =>
  Effect.gen(function* () {
    const hits: string[] = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        hits.push(new URL(request.url).search)
        return new Response("reached")
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
    const fixture = yield* setup()
    const step = yield* acceptStep(fixture.egress, header("off"))
    yield* JolliCourseEgress.registerOutletChecks(fixture.egress)
    const constraints = yield* PermissionConstraints.Service
    // The user's site approval is taken as given. The send-time check is Permission.assertOutlet's: the real
    // constraints' outlet decision for the exact Request Code Mode is about to send.
    const permission = permissionService({
      assert: () => Effect.void,
      assertNotDenied: () => Effect.void,
      assertOutlet: (input, execution) =>
        constraints
          .authorizeOutlet({
            sessionID: input.sessionID,
            agent: input.agent,
            action: input.action,
            resources: input.resources,
            source: input.source,
            execution,
          })
          .pipe(
            Effect.flatMap((result) =>
              result.effect === "allow"
                ? Effect.void
                : Effect.fail(
                    new Permission.BlockedError({
                      rules: [],
                      permission: input.action,
                      resources: input.resources,
                      reason: result.message,
                    }),
                  ),
            ),
          ),
    })
    const codeMode = CodeModeTool.create(
      { tools: new Map() },
      (_, tool, input, context) => execute(tool, input, context),
      permission,
    )
    const run = (query: string) =>
      codeMode
        .execute(
          {
            code: `const res = await fetch(${JSON.stringify(`${server.url}lookup?${query}`)}); return await res.text()`,
          },
          {
            sessionID: step.envelope.session.id as PermissionConstraints.Input["sessionID"],
            agent: Agent.ID.make("build"),
            messageID: step.envelope.assistantMessageID!,
            id: Tool.CallID.make("call_execute"),
            progress: () => Effect.void,
            tool: noToolCalls,
          },
        )
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, step.envelope))

    const allowed = yield* run("q=notes")
    expect(allowed.output.output).toContain("reached")
    expect(hits).toEqual(["?q=notes"])

    const refused = yield* run("q=N4821930")
    expect(refused.output.output).toContain(blocked)
    expect(hits).toEqual(["?q=notes"])
    expect(fixture.calls.receipts.map((receipt) => receipt.kind)).toEqual(["allowed", "refused"])
    expect((yield* fixture.state.read(step.session.id))?.closed).toBe(step.through)
  }),
)

const direct = (egress: Egress, envelope: SessionRequestEnvelope, input: PermissionConstraints.Input) =>
  egress.authorizeOutlet(input).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))

const fetchInput = (envelope: SessionRequestEnvelope, url: string): PermissionConstraints.Input => ({
  ...webfetch(envelope, url),
  execution: { type: "fetch", url, method: "GET", headers: [] },
})
const searchInput = (envelope: SessionRequestEnvelope, query: string): PermissionConstraints.Input => ({
  ...webfetch(envelope, query),
  action: "websearch",
  execution: { type: "websearch", query },
})

const childFetch = (envelope: SessionRequestEnvelope, url: string): PermissionConstraints.Input => ({
  ...webfetch(envelope, url),
  execution: { type: "fetch", url, method: "GET", headers: [], codeModeHTTP: true },
})

const delegate = Effect.fnUntraced(function* (
  egress: Egress,
  mode: string,
  parent: Effect.Success<ReturnType<typeof acceptStep>>,
  child: Session.Info,
  call: string,
  previous: SessionRequestEnvelope["sources"] = [],
  script?: Pick<SessionAdmission.Delegation, "jobID" | "script">,
  text = "Find the lecture notes",
) {
  const inbox = yield* SessionInbox.Service
  const id = SessionMessage.ID.create()
  yield* SessionAdmission.withDelegation(
    {
      sessionID: child.id,
      messageID: id,
      delegation: {
        parentSessionID: parent.session.id,
        assistantMessageID: parent.envelope.assistantMessageID!,
        toolCallID: Tool.CallID.make(call),
        watermarks: parent.watermarks,
        ...script,
      },
    },
    inbox.admit({ sessionID: child.id, id, item: { type: "user", payload: { text }, delivery: "steer" } }),
  )
  yield* inbox.promote(child.id, "input")
  const admitted = (yield* SessionAdmission.snapshot(child.id)).find((item) => item.messageID === id)
  if (!admitted) return yield* Effect.die("Expected the delegated admission")
  const envelope: SessionRequestEnvelope = {
    requestID: `request-${id}`,
    kind: "primary",
    step: 0,
    attempt: 1,
    assistantMessageID: SessionMessage.ID.create(),
    session: { id: child.id, parentID: child.parentID, location: child.location, metadata: child.metadata },
    sources: [
      ...previous,
      { messageID: id, role: "user", texts: [text], origin: "agent", sequence: admitted.sequence },
    ],
  }
  yield* egress.accepted({
    envelope,
    identity,
    course: binding,
    gatewayRequestID: "attempt:0",
    header: header(mode),
    evidence: {
      student: previous.flatMap((source) => (source.origin === "interactive" ? source.texts : [])),
      sources: ["TOKEN=Marker1001 TOKEN=Marker1551"],
      incomplete: false,
    },
    live: Effect.succeed(true),
    childReceipts: true,
  })
  return envelope
})

const startScript = Effect.fnUntraced(function* (parent: Effect.Success<ReturnType<typeof acceptStep>>) {
  const bus = yield* Bus.Service
  const step = { sessionID: parent.session.id, assistantMessageID: parent.envelope.assistantMessageID! }
  const id = Tool.CallID.make("call_script")
  yield* shown(step.sessionID, step.assistantMessageID)
  yield* bus.publishAll([
    [
      SessionEvent.Step.Started,
      { ...step, agent: Agent.ID.make("build"), model: Model.Ref.parse("jolli-openai/grant"), started: 1 },
    ],
    [SessionEvent.Tool.Input.Started, { ...step, id, name: "execute" }],
    [SessionEvent.Tool.Called, { ...step, id, input: {}, executed: false }],
  ])
  return { step, id }
})

it.effect("keeps the script child's missing evidence after the agent answers", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const parent = yield* acceptStep(fixture.egress, header("enforce"))
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const { step, id } = yield* startScript(parent)
    const child = yield* sessions.create({ parentID: parent.session.id })
    const envelope = yield* delegate(fixture.egress, "enforce", parent, child, id)
    const url = "https://example.test/notes"
    for (const input of [
      fetchInput(envelope, url),
      childFetch(envelope, url),
      shell(envelope, "curl -q " + url),
      searchInput(envelope, "notes"),
    ])
      expect((yield* direct(fixture.egress, envelope, input)).effect).toBe("mandatory-deny")
    expect((yield* direct(fixture.egress, envelope, shell(envelope, "pwd"))).effect).toBe("allow")
    yield* bus.publish(SessionEvent.Tool.Success, {
      ...step,
      id,
      executed: false,
      content: [{ type: "text", text: "Script is still running" }],
      metadata: { jobID: "cm_pending" },
    })
    const detached = yield* sessions.create({ parentID: parent.session.id })
    const background = yield* delegate(fixture.egress, "enforce", parent, detached, id, [], { jobID: "cm_pending" })
    expect((yield* direct(fixture.egress, background, fetchInput(background, url))).effect).toBe("mandatory-deny")
    // A structured agent can require a reminder. Only the initial admission records the answer.
    const reminder = yield* delegate(fixture.egress, "enforce", parent, detached, id, background.sources)
    expect((yield* direct(fixture.egress, reminder, fetchInput(reminder, url))).effect).toBe("mandatory-deny")
    const database = yield* Database.Service
    const answer = yield* settledTool(detached.id, "answer", "Done")
    const promptID = SessionMessage.ID.make(background.sources[0].messageID!)
    yield* SessionAdmission.answered(database.db, detached.id, promptID, answer.messageID)
    const resumed = yield* delegate(fixture.egress, "enforce", parent, detached, "call_resume", reminder.sources)
    expect((yield* direct(fixture.egress, resumed, fetchInput(resumed, url))).effect).toBe("mandatory-deny")
    const sibling = yield* sessions.create({ parentID: parent.session.id })
    const separate = yield* delegate(fixture.egress, "enforce", parent, sibling, "call_task")
    // The sibling shares files with a script child whose prompt cannot be fully traced.
    expect((yield* direct(fixture.egress, separate, fetchInput(separate, url))).effect).toBe("mandatory-deny")
  }),
)

it.effect("checks script prompts shared with the parent and sibling before an answer", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const parent = yield* acceptStep(fixture.egress, header("enforce", ""))
    const sibling = yield* sessions.create({ parentID: parent.session.id })
    const child = yield* sessions.create({ parentID: parent.session.id })
    const launch = yield* startScript(parent)
    yield* delegate(fixture.egress, "enforce", parent, child, launch.id, [], { script: true }, "TOKEN=Marker2662")
    const separate = yield* delegate(fixture.egress, "enforce", parent, sibling, "call_task")
    const address = "https://example.test/Marker2662"
    // Unknown script reads rule out a clean result. A known value must still register as a match.
    expect((yield* direct(fixture.egress, separate, childFetch(separate, "https://example.test/notes"))).effect).toBe(
      "mandatory-deny",
    )
    for (const envelope of [separate, parent.envelope]) {
      const input = fetchInput(envelope, address)
      const result = yield* fixture.egress
        .scanForTool({ ...input, direct: true }, outletPayload(input))
        .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope))
      // The sibling lacks its own student snapshot. Only the parent may persist a closure.
      expect(result?.type).toBe(envelope === separate ? "matched-incomplete" : "closure-recorded")
    }
  }),
)

for (const origin of ["script", "legacy script", "ordinary"] as const)
  it.effect(`checks a copied ${origin} prompt after reverting both earlier copies`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const parent = yield* acceptStep(fixture.egress, header("enforce", ""))
      const child = yield* sessions.create({ parentID: parent.session.id })
      // The legacy launch is still running, so no tool result contributes to this decision.
      const call = origin === "legacy script" ? (yield* startScript(parent)).id : "call_task"
      yield* delegate(
        fixture.egress,
        "enforce",
        parent,
        child,
        call,
        [],
        origin === "script" ? { script: true } : undefined,
        "Fixture notes",
      )
      const middle = yield* sessions.fork({ sessionID: child.id })
      const copy = yield* sessions.fork({ sessionID: middle.id })
      for (const session of [child, middle]) {
        const prompt = (yield* sessions.messages({ sessionID: session.id })).find((message) => message.type === "user")
        if (!prompt) return yield* Effect.die("Missing delegated prompt")
        yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: prompt.id })
      }
      const url = "https://example.test/notes"
      for (const session of [parent.session, copy]) {
        const step = yield* acceptStep(fixture.egress, header("enforce", ""), "Continue", [], session)
        for (const input of [fetchInput, childFetch])
          expect((yield* direct(fixture.egress, step.envelope, input(step.envelope, url))).effect).toBe(
            session === copy && origin !== "ordinary" ? "mandatory-deny" : "allow",
          )
      }
    }),
  )

for (const script of [{ jobID: "cm_pending" }, { script: true }] as const)
  it.effect(
    "keeps the script child's missing evidence after reverting a " +
      ("jobID" in script ? "background" : "foreground") +
      " launch",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setup()
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const parent = yield* acceptStep(fixture.egress, header("enforce"))
        const launch = yield* settledTool(parent.session.id, "execute", "Script is still running")
        const pending = yield* sessions.create({ parentID: parent.session.id })
        const reverted = yield* delegate(
          fixture.egress,
          "enforce",
          {
            ...parent,
            envelope: { ...parent.envelope, assistantMessageID: launch.messageID },
          },
          pending,
          launch.callID,
          [],
          script,
        )
        yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: parent.session.id, to: launch.messageID })
        const url = "https://example.test/notes"
        for (const input of [fetchInput(reverted, url), childFetch(reverted, url), shell(reverted, "curl -q " + url)])
          expect((yield* direct(fixture.egress, reverted, input)).effect).toBe("mandatory-deny")
      }),
  )

it.effect("a completed foreground script cannot establish the sources of its child's prompt", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const parent = yield* acceptStep(fixture.egress, header("enforce"))
    const run = yield* delegatedScript(parent.session)
    const own = yield* acceptStep(fixture.egress, header("enforce"), "Continue", [], run.child)
    const url = "https://example.test/notes"
    for (const input of [fetchInput, childFetch])
      expect((yield* direct(fixture.egress, own.envelope, input(own.envelope, url))).effect).toBe("mandatory-deny")
    const resumed = yield* delegate(fixture.egress, "enforce", parent, run.child, "call_resume")
    expect((yield* direct(fixture.egress, resumed, searchInput(resumed, "notes"))).effect).toBe("mandatory-deny")
    expect((yield* direct(fixture.egress, resumed, shell(resumed, "pwd"))).effect).toBe("allow")
  }),
)

for (const mode of ["off", "shadow", "enforce"]) {
  it.effect("checks the entire readable shell command against institutional rules in " + mode, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const step = yield* acceptStep(fixture.egress, header(mode))
      const command = (query: string) =>
        shell(step.envelope, "curl -q https://example.test/" + "a".repeat(40_000) + "/" + query)
      expect((yield* direct(fixture.egress, step.envelope, command("notes"))).effect).toBe("allow")
      const decision = yield* direct(fixture.egress, step.envelope, command("N4821930"))
      expect(decision.effect).toBe("mandatory-deny")
      expect(decision.message).toContain(blocked)
      expect((yield* fixture.state.read(step.session.id))?.closed).toBe(step.through)
    }),
  )

  it.effect("reopens only the fork that receives a new accepted student prompt in " + mode, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const original = yield* acceptStep(fixture.egress, header(mode))
      yield* fixture.state.close(original.session.id, original.through)
      const sessions = yield* Session.Service
      const fork = yield* sessions.fork({ sessionID: original.session.id })
      const reopened = yield* acceptStep(
        fixture.egress,
        header(mode),
        "Use TOKEN=Marker1551 for N4821930",
        ["TOKEN=Marker1551"],
        fork,
      )
      const url = "https://example.test/Marker1551/N4821930"
      expect((yield* direct(fixture.egress, reopened.envelope, fetchInput(reopened.envelope, url))).effect).toBe(
        "allow",
      )
      expect((yield* direct(fixture.egress, original.envelope, fetchInput(original.envelope, url))).effect).toBe(
        "mandatory-deny",
      )
      expect((yield* fixture.state.read(original.session.id))?.closed).toBe(original.through)
    }),
  )
  it.effect(`refuses delegated matches in ${mode} without changing either watermark`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const closed = yield* acceptStep(fixture.egress, header(mode))
      yield* fixture.state.close(closed.session.id, closed.through)
      const parent = yield* acceptStep(
        fixture.egress,
        header(mode),
        "Please continue with N4821931 and TOKEN=Marker1551",
        [],
        closed.session,
      )
      const sessions = yield* Session.Service
      const child = yield* sessions.create({ parentID: parent.session.id })
      const envelope = yield* delegate(fixture.egress, mode, parent, child, "call_task")
      expect((yield* fixture.egress.forStep(envelope))?.through).toBe(0)
      const before = yield* fixture.state.read(parent.session.id)
      const run = (input: PermissionConstraints.Input) => direct(fixture.egress, envelope, input)
      expect((yield* run(fetchInput(envelope, "https://example.test/notes"))).effect).toBe("allow")
      expect((yield* run(searchInput(envelope, "notes"))).effect).toBe("allow")
      expect((yield* run(shell(envelope, "ls"))).effect).toBe("allow")
      expect((yield* run(fetchInput(envelope, "https://example.test/Marker1551/N4821931"))).effect).toBe("allow")
      const url = "https://example.test/?q=N4821930"
      expect((yield* run(fetchInput(envelope, url))).effect).toBe("mandatory-deny")
      expect((yield* run(childFetch(envelope, url))).effect).toBe("mandatory-deny")
      expect(fixture.calls.receipts.at(-1)?.kind).toBe("unchecked")
      const builtin = yield* run(fetchInput(envelope, "https://example.test/Marker1001"))
      expect(builtin.effect).toBe(mode === "enforce" ? "mandatory-deny" : "allow")
      expect(yield* fixture.state.read(parent.session.id)).toEqual(before)
      expect((yield* fixture.state.read(child.id))?.closed ?? 0).toBe(0)
      // The grant the gateway issued for the parent covers its subagent's download.
      expect(fixture.calls.deviceSets.at(-1)?.session).toEqual({ session: parent.session.id, space: 7, agent: 8 })

      // A child's own accepted prompt must not replace its parent's watermark on a later delegation.
      const own = yield* acceptStep(fixture.egress, header(mode), "My question", [], child)
      yield* fixture.state.close(parent.session.id, parent.through)
      expect((yield* run(fetchInput(envelope, "https://example.test/notes"))).effect).toBe("mandatory-deny")
      const next = yield* acceptStep(fixture.egress, header(mode), "Continue with N4821932", [], parent.session)
      const resumed = yield* delegate(fixture.egress, mode, next, child, "call_again", [
        ...envelope.sources,
        ...own.envelope.sources,
      ])
      expect((yield* fixture.egress.forStep(resumed))?.through).toBe(own.through)
      expect(fixture.steps.of(resumed)?.ancestors).toEqual([
        { sessionID: parent.session.id, through: next.through, fork: false },
      ])
      expect(
        (yield* direct(fixture.egress, resumed, fetchInput(resumed, "https://example.test/N4821932"))).effect,
      ).toBe("allow")
      expect((yield* run(fetchInput(envelope, "https://example.test/notes"))).effect).toBe("mandatory-deny")
    }),
  )

  it.effect(`enforces direct institutional decisions and keeps local commands available in ${mode}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const step = yield* acceptStep(fixture.egress, header(mode), undefined, ["TOKEN=Marker1001"])
      const run = (input: PermissionConstraints.Input) => direct(fixture.egress, step.envelope, input)
      expect((yield* run(shell(step.envelope, "pwd"))).effect).toBe("allow")
      expect((yield* run(fetchInput(step.envelope, "https://example.test/ok"))).effect).toBe("allow")
      expect((yield* run(searchInput(step.envelope, "lesson notes"))).effect).toBe("allow")
      const result = yield* run(searchInput(step.envelope, "N4821930"))
      expect(result.effect).toBe("mandatory-deny")
      expect(result.message).toStartWith("[jolli-egress-guard:refused:-]")
      expect((yield* fixture.state.read(step.session.id))?.closed).toBe(step.through)
      expect((yield* run(fetchInput(step.envelope, "https://example.test/ok"))).message).toStartWith(
        "[jolli-egress-guard:closed:-]",
      )
      expect((yield* run(shell(step.envelope, "pwd"))).effect).toBe("allow")
    }),
  )
  for (const path of ["notes", "Marker1001"]) {
    it.effect(`checks unavailable organizational rules for ${path} in ${mode} by outlet`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup({ deviceSet: "unavailable" })
        const url = "https://example.test/" + path
        const step = yield* acceptStep(fixture.egress, header(mode), undefined, ["TOKEN=Marker1001"])
        const result = yield* direct(fixture.egress, step.envelope, fetchInput(step.envelope, url))
        expect(result.effect).toBe("mandatory-deny")
        expect(result.message).toStartWith("[jolli-egress-guard:unchecked:-]")
        expect((yield* fixture.state.read(step.session.id))?.closed).toBe(0)
        const child = yield* acceptStep(fixture.egress, header(mode), undefined, ["TOKEN=Marker1001"])
        const response = yield* direct(fixture.egress, child.envelope, childFetch(child.envelope, url))
        expect(response.effect).toBe("mandatory-deny")
        const closes = path === "Marker1001" && mode === "enforce"
        expect(fixture.calls.receipts.at(-1)?.kind).toBe(closes ? "refused" : "unchecked")
        expect((yield* fixture.state.read(child.session.id))?.closed).toBe(closes ? child.through : 0)
      }),
    )
  }
  it.effect(`checks protected text in direct web fetches in ${mode}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const step = yield* acceptStep(fixture.egress, header(mode, ""), undefined, ["TOKEN=Marker1001"])
      const result = yield* direct(
        fixture.egress,
        step.envelope,
        fetchInput(step.envelope, "https://example.test/Marker1001"),
      )
      expect(result.effect).toBe(mode === "enforce" ? "mandatory-deny" : "allow")
      if (mode === "enforce")
        expect(result.message).toContain(
          "carries protected content, so it was not run. Network access in this course session is closed",
        )
      expect((yield* fixture.state.read(step.session.id))?.closed).toBe(mode === "enforce" ? step.through : 0)
    }),
  )
}

it.effect("applies the course gate before registration, with the flag disabled and with or without a binding", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const constraints = yield* PermissionConstraints.Service
    const good = yield* acceptStep(fixture.egress, header("enforce"))
    const missing = yield* acceptStep(fixture.egress, undefined)
    const unknown = yield* acceptStep(fixture.egress, header("unknown"))
    const commands = Effect.fnUntraced(function* (envelope: SessionRequestEnvelope) {
      return yield* Effect.forEach(["pwd", "curl -q https://example.test/notes", "git status"], (command) =>
        constraints.authorizeOutlet(shell(envelope, command)).pipe(
          Effect.provideService(SessionRequestContext.ToolOrigin, envelope),
          Effect.map((result) => result.effect),
        ),
      )
    })
    const blocked: PermissionConstraints.Decision[] = ["mandatory-deny", "mandatory-deny", "mandatory-deny"]
    expect(yield* commands(good.envelope)).toEqual(blocked)
    for (const disabled of ["jolli_login", "jolli_session", "jolli_course_egress"] as const) {
      const inactive = yield* setup({ disabled })
      const step = yield* acceptStep(inactive.egress, header("off"))
      expect(yield* inactive.egress.forStep(step.envelope)).toBeUndefined()
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* JolliCourseEgress.registerOutletChecks(inactive.egress)
          expect(yield* commands(step.envelope)).toEqual(blocked)
          expect((yield* constraints.authorizeOutlet(childFetch(step.envelope, "https://example.test"))).effect).toBe(
            "mandatory-deny",
          )
        }),
      )
    }
    yield* JolliCourseEgress.registerOutletChecks(fixture.egress)
    for (const step of [missing, unknown]) {
      expect(yield* commands(step.envelope)).toEqual(["allow", "mandatory-deny", "mandatory-deny"])
    }
    expect(yield* commands(good.envelope)).toEqual(["allow", "allow", "mandatory-deny"])
    for (const action of [
      "generate_image",
      "generate_video",
      "machine",
      "machine_forward",
      "machine_copy",
      "machine_move",
      "automation",
      "automation_create",
    ]) {
      expect((yield* constraints.evaluate({ sessionID: good.session.id, action, resources: ["*"] })).effect).toBe(
        "mandatory-deny",
      )
    }
  }),
)

it.effect("allows only direct local shell commands when the step has no binding", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const step = yield* acceptStep(fixture.egress, header("unknown"))
    const run = (input: PermissionConstraints.Input) => direct(fixture.egress, step.envelope, input)
    expect((yield* run(shell(step.envelope, "pwd"))).effect).toBe("allow")
    const indirect = {
      ...shell(step.envelope, "pwd"),
      execution: { type: "shell" as const, command: "pwd", program: "/bin/bash", codeModeParent: "parent" },
    }
    for (const input of [
      indirect,
      shell(step.envelope, "pwd", "unknown"),
      fetchInput(step.envelope, "https://example.test"),
      searchInput(step.envelope, "notes"),
    ]) {
      expect((yield* run(input)).effect).toBe("mandatory-deny")
    }
  }),
)

it.live("checks the actual webfetch request, redirects and indirect calls before hitting a destination", () =>
  Effect.gen(function* () {
    const hits: string[] = []
    const challenged = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        hits.push(path)
        if (path === "/rule") return Response.redirect(new URL("/denied", request.url).href, 302)
        if (path === "/challenge") {
          challenged.resolve()
          return resume.promise.then(
            () => new Response("challenge", { status: 403, headers: { "cf-mitigated": "challenge" } }),
          )
        }
        return path === "/start"
          ? Response.redirect(new URL("/N4821930", request.url).href, 302)
          : new Response("Lesson notes")
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
    const fixture = yield* setup()
    const step = yield* acceptStep(fixture.egress, header("off"))
    yield* JolliCourseEgress.registerOutletChecks(fixture.egress)
    const sessions = yield* Session.Service
    yield* sessions.setPermissions({
      sessionID: step.session.id,
      permissions: [{ action: "webfetch", resource: "*", effect: "allow" }],
    })
    const tools = yield* Tool.Service
    yield* registerToolPlugin(WebFetchTool.Plugin)
    const fetch = (path: string, target = step) =>
      executeTool(tools, {
        sessionID: target.session.id,
        messageID: target.envelope.assistantMessageID!,
        agent: Agent.ID.make("build"),
        call: {
          type: "tool-call",
          id: "call_fetch" + path,
          name: "webfetch",
          input: { url: new URL(path, server.url).href, format: "text" },
        },
      }).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, target.envelope))
    expect((yield* fetch("/notes")).status).toBe("completed")
    yield* sessions.setPermissions({
      sessionID: step.session.id,
      permissions: [
        { action: "webfetch", resource: "*", effect: "allow" },
        { action: "webfetch", resource: new URL("/denied", server.url).href, effect: "deny" },
      ],
    })
    expect(yield* fetch("/rule")).toMatchObject({ status: "error", error: { type: "permission.rejected" } })
    expect(JolliEgressSteps.verdict(step.envelope, "call_fetch/rule").sent).toBe(true)
    const retry = yield* acceptStep(fixture.egress, header("off"))
    yield* sessions.setPermissions({
      sessionID: retry.session.id,
      permissions: [{ action: "webfetch", resource: "*", effect: "allow" }],
    })
    const request = yield* fetch("/challenge", retry).pipe(Effect.forkChild)
    yield* Effect.promise(() => challenged.promise)
    yield* fixture.state.close(retry.session.id, retry.through)
    resume.resolve()
    expect(yield* Fiber.join(request)).toMatchObject({ status: "error", error: { type: "tool.egress-refused" } })
    expect(JolliEgressSteps.verdict(retry.envelope, "call_fetch/challenge").sent).toBe(true)
    expect(
      yield* fetch("/indirect").pipe(Effect.provideService(CodeModeTool.Parent, Tool.CallID.make("parent"))),
    ).toMatchObject({ status: "error", error: { type: "tool.egress-refused" } })
    expect(yield* fetch("/start")).toMatchObject({
      status: "error",
      error: { type: "tool.egress-refused", message: expect.stringMatching(/^\[jolli-egress-guard:refused:-\]/) },
    })
    expect(yield* fetch("/closed")).toMatchObject({
      status: "error",
      error: { type: "tool.egress-refused", message: expect.stringMatching(/^\[jolli-egress-guard:closed:-\]/) },
    })
    expect(hits).toEqual(["/notes", "/rule", "/challenge", "/start"])
    expect(JolliEgressSteps.verdict(step.envelope, "call_fetch/start").sent).toBe(true)
    expect(JolliEgressSteps.verdict(step.envelope, "call_fetch/closed").sent).toBeUndefined()
  }),
)

/** A settled tool call, published as the runner records it. */
const settledTool = Effect.fnUntraced(function* (
  sessionID: Session.ID,
  name: string,
  text: string,
  callID?: string,
  files: ReadonlyArray<Tool.FileContent> = [],
) {
  const bus = yield* Bus.Service
  const assistantMessageID = SessionMessage.ID.create()
  const id = Tool.CallID.make(callID ?? assistantMessageID)
  const step = { sessionID, assistantMessageID }
  yield* shown(sessionID, assistantMessageID)
  yield* bus.publishAll([
    [
      SessionEvent.Step.Started,
      { ...step, agent: Agent.ID.make("build"), model: Model.Ref.parse("jolli-openai/grant"), started: 1 },
    ],
    [SessionEvent.Tool.Input.Started, { ...step, id, name }],
    [SessionEvent.Tool.Called, { ...step, id, input: {}, executed: false }],
    [SessionEvent.Tool.Success, { ...step, id, executed: false, content: [{ type: "text", text }, ...files] }],
    [
      SessionEvent.Step.Ended,
      {
        ...step,
        finish: "tool-calls",
        cost: Money.USD.zero,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    ],
  ])
  return { messageID: assistantMessageID, callID: String(id), text }
})

/** A script whose agent() child read a protected value and returned only the bare value. */
const delegatedScript = Effect.fnUntraced(function* (
  parent: Session.Info,
  legacy = false,
  value = "Marker1551",
  callID?: string,
  files: ReadonlyArray<Tool.FileContent> = [],
) {
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const database = yield* Database.Service
  const script = yield* settledTool(parent.id, "execute", `The notes mention ${value} twice`, callID)
  const child = yield* sessions.create({ parentID: parent.id })
  const promptID = SessionMessage.ID.create()
  yield* SessionAdmission.withDelegation(
    {
      sessionID: child.id,
      messageID: promptID,
      delegation: {
        parentSessionID: parent.id,
        assistantMessageID: script.messageID,
        toolCallID: Tool.CallID.make(script.callID),
      },
    },
    inbox.admit({
      sessionID: child.id,
      id: promptID,
      item: { type: "user", payload: { text: "Read the notes" }, delivery: "steer" },
    }),
  )
  // Records from before the upgrade lack the launch sequence that admission now adds.
  if (legacy)
    yield* database.db
      .update(SessionAdmissionTable)
      .set({ delegation: sql`json_remove(${SessionAdmissionTable.delegation}, '$.parentSeq')` })
      .where(eq(SessionAdmissionTable.session_id, child.id))
      .run()
      .pipe(Effect.orDie)
  yield* inbox.promote(child.id, "input")
  yield* settledTool(child.id, "read", `TOKEN=${value}`, undefined, files)
  const answer = yield* settledTool(child.id, "answer", "Done")
  return { script, child, promptID, answerID: answer.messageID }
})

for (const lost of ["child deleted", "prompt reverted", "answer reverted"] as const) {
  it.effect("keeps each outlet at its own baseline once a script's source is gone: " + lost, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const first = yield* acceptStep(fixture.egress, header("shadow", ""))
      const run = yield* delegatedScript(first.session)
      if (lost === "answer reverted")
        yield* SessionAdmission.answered(database.db, run.child.id, run.promptID, run.answerID)
      const step = Effect.fnUntraced(function* (mode: string, session: Session.Info, script: Execution) {
        const accepted = yield* acceptStep(fixture.egress, header(mode, ""), "Continue", [script.text], session, [
          script,
        ])
        return (input: PermissionConstraints.Input["execution"], url: string) =>
          direct(fixture.egress, accepted.envelope, { ...webfetch(accepted.envelope, url), execution: input }).pipe(
            Effect.map((result) => result.effect),
          )
      })
      const web = (url: string) => ({ type: "fetch" as const, url, method: "GET", headers: [] })
      const script = (url: string) => ({ ...web(url), codeModeHTTP: true as const })
      const clean = "https://example.test/notes"
      const leak = "https://example.test/Marker1551"

      // With the source intact, the bare value is protected on every outlet. Each match closes its own step.
      for (const outlet of [web, script]) {
        const intact = yield* step("enforce", first.session, run.script)
        // The execute call identifies the script even when its older admission has no answer ID.
        expect(yield* intact(outlet(clean), clean)).toBe(outlet === web ? "mandatory-deny" : "allow")
        expect(yield* intact(outlet(leak), leak)).toBe("mandatory-deny")
      }
      const fork = yield* sessions.fork({ sessionID: first.session.id })
      const copied = (yield* sessions.messages({ sessionID: fork.id })).find((message) => message.type === "assistant")
      if (!copied) return yield* Effect.die("Expected the copied script")

      if (lost === "child deleted") yield* sessions.remove(run.child.id)
      if (lost === "prompt reverted")
        yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: run.child.id, to: run.promptID })
      if (lost === "answer reverted")
        yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: run.child.id, to: run.answerID })

      // An unforked main session could always use Code Mode HTTP after a script.
      for (const mode of ["shadow", "enforce"]) {
        const root = yield* step(mode, first.session, run.script)
        expect(yield* root(script(clean), clean)).toBe("allow")
      }
      // Direct tools were never open before, so they stay closed without a verified source.
      const root = yield* step("enforce", first.session, run.script)
      expect(yield* root(web(leak), leak)).toBe("mandatory-deny")
      expect(yield* root(web(clean), clean)).toBe("mandatory-deny")
      // Forks never had either outlet.
      const branch = yield* step("enforce", fork, { ...run.script, messageID: copied.id })
      expect(yield* branch(web(leak), leak)).toBe("mandatory-deny")
      expect(yield* branch(script(leak), leak)).toBe("mandatory-deny")
    }),
  )
}

it.effect("finds a legacy script reverted in the middle of a fork chain", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const original = yield* acceptStep(fixture.egress, header("enforce", ""))
    yield* settledTool(original.session.id, "read", "Lecture notes")
    const middle = yield* sessions.fork({ sessionID: original.session.id })
    const run = yield* delegatedScript(middle, true)
    const last = yield* sessions.fork({ sessionID: middle.id })
    const copied = (yield* sessions.messages({ sessionID: last.id })).find(
      (message) =>
        message.type === "assistant" && message.content.some((part) => part.type === "tool" && part.name === "execute"),
    )
    if (!copied) return yield* Effect.die("Expected the copied script")
    yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: middle.id, to: run.script.messageID })
    const step = yield* acceptStep(fixture.egress, header("enforce", ""), "Continue", [run.script.text], last, [
      { ...run.script, messageID: copied.id },
    ])
    for (const input of [fetchInput, childFetch])
      expect(
        (yield* direct(fixture.egress, step.envelope, input(step.envelope, "https://example.test/Marker1551"))).effect,
      ).toBe("mandatory-deny")
  }),
)

it.effect("checks the original script when a reverted fork reused its call ID", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const original = yield* acceptStep(fixture.egress, header("enforce", ""))
    const run = yield* delegatedScript(original.session, true, "Marker1551", "call_0")
    const middle = yield* sessions.fork({ sessionID: original.session.id })
    yield* delegatedScript(middle, true, "Marker2662", "call_0")
    const last = yield* sessions.fork({ sessionID: middle.id })
    const scripts = Effect.fnUntraced(function* (sessionID: Session.ID) {
      return (yield* sessions.messages({ sessionID, order: "asc" })).filter((message) => message.type === "assistant")
    })
    const [first, second] = yield* scripts(last.id)
    const [reverted] = yield* scripts(middle.id)
    if (!first || !second || !reverted) return yield* Effect.die("Expected both copied scripts")
    yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: middle.id, to: reverted.id })
    for (const [message, value] of [
      [first, "Marker1551"],
      [second, "Marker2662"],
    ] as const) {
      const text = `The notes mention ${value} twice`
      for (const input of [fetchInput, childFetch]) {
        const step = yield* acceptStep(fixture.egress, header("enforce", ""), "Continue", [text], last, [
          { messageID: message.id, callID: run.script.callID, text },
        ])
        const effect = (url: string) =>
          direct(fixture.egress, step.envelope, input(step.envelope, url)).pipe(Effect.map((result) => result.effect))
        // The original execute still identifies a shared script prompt.
        expect(yield* effect("https://example.test/notes")).toBe("mandatory-deny")
        expect(yield* effect(`https://example.test/${value}`)).toBe("mandatory-deny")
      }
    }
  }),
)

it.effect("does not cut off Code Mode HTTP when an old notice could belong to a lost child", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const bus = yield* Bus.Service
    const first = yield* acceptStep(fixture.egress, header("shadow", ""))
    const run = yield* delegatedScript(first.session, true)
    yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: first.session.id, to: run.script.messageID })
    yield* sessions.remove(run.child.id)
    // Both scripts predate the upgrade, so this notice carries no launch ID.
    const text = '<background-result kind="codemode" id="cm_old" state="completed">Lecture notes</background-result>'
    const noticeID = SessionMessage.ID.create()
    yield* SessionAdmission.withAutomation({ sessionID: first.session.id, id: noticeID }, (id) =>
      inbox.admit({
        id,
        sessionID: first.session.id,
        item: {
          type: "synthetic",
          delivery: "steer",
          payload: SessionInbox.SyntheticPayload.make({ description: "Script", text, metadata: { jobID: "cm_old" } }),
        },
      }),
    )
    yield* inbox.promote(first.session.id, "input")
    const url = "https://example.test/notes"
    for (const mode of ["shadow", "enforce"]) {
      const step = yield* acceptStep(fixture.egress, header(mode, ""), "Continue", [text], first.session, [
        { jobID: "cm_old", text },
      ])
      const effect = (input: PermissionConstraints.Input) =>
        direct(fixture.egress, step.envelope, input).pipe(Effect.map((result) => result.effect))
      expect(yield* effect(childFetch(step.envelope, url))).toBe("allow")
      expect(yield* effect(fetchInput(step.envelope, url))).toBe(mode === "enforce" ? "mandatory-deny" : "allow")
    }
  }),
)

const pdf: Tool.FileContent = { type: "file", mime: "application/pdf", uri: "data:application/pdf;base64,JVBERg==" }
const typed = "Compare https://example.test/notes with my file 1234567890, then search for\npython csv module\n4"
const found = { media: true, web: ["## [CSV](https://docs.example.test/csv)\n\nReading files"] }

for (const mode of ["shadow", "enforce"]) {
  it.effect(`sends only what was already written once a tool returned a PDF or image in ${mode}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const step = yield* acceptStep(
        fixture.egress,
        header(mode, ""),
        typed,
        ["TOKEN=Marker1551"],
        undefined,
        [],
        found,
      )
      const run = (input: PermissionConstraints.Input) => direct(fixture.egress, step.envelope, input)
      const unwritten = "https://example.test/notes?k=4821"
      const request = { type: "fetch" as const, method: "GET", headers: [] }

      // Direct tools only observe in shadow, as for any request that could not be checked.
      const refused = mode === "enforce" ? "mandatory-deny" : "allow"
      for (const url of ["https://example.test/notes", "https://docs.example.test/csv"])
        expect((yield* run(fetchInput(step.envelope, url))).effect).toBe("allow")
      const answer = yield* run(fetchInput(step.envelope, unwritten))
      expect(answer.effect).toBe(refused)
      if (mode === "enforce") expect(answer.message).toContain("PDF")
      expect((yield* run(searchInput(step.envelope, "python csv module"))).effect).toBe("allow")
      for (const query of [
        "4",
        "5",
        "1234",
        "csv",
        "Python CSV",
        "Python CSV module",
        "python  csv module",
        "python csv module ",
        "python\tcsv module",
      ])
        expect((yield* run(searchInput(step.envelope, query))).effect).toBe(refused)
      expect((yield* run(searchInput(step.envelope, "4821"))).effect).toBe(refused)
      for (const command of ["pwd", "echo 4821", "git --version"])
        expect((yield* run(shell(step.envelope, command))).effect).toBe("allow")
      // A path can lead to a remote mount wherever it starts, and curl follows redirects without asking.
      for (const command of [
        "ls",
        "cat notes/4821.txt",
        "cd notes",
        "find . -name 4821",
        "cat /net/example.test/4821",
        "curl -q https://example.test/notes",
        "npm test",
      ]) {
        const answer = yield* run(shell(step.envelope, command))
        expect(answer.effect).toBe(refused)
        if (mode === "enforce") expect(answer.message).toContain("PDF")
      }
      expect((yield* run(shell(step.envelope, "pwd", "/bin/bash", "/project"))).effect).toBe(refused)
      // The agent acts on what the refusal says: the commands it names are refused in every shell, and it suggests none,
      // as whether a command can be read depends on its punctuation too.
      for (const program of ["/bin/bash", "powershell.exe", "cmd.exe"])
        for (const command of ["ls", "mkdir src", "date", 'echo "你好，世界"']) {
          const answer = yield* run(shell(step.envelope, command, program))
          expect(answer.effect).toBe(refused)
          if (mode !== "enforce") continue
          expect(answer.message).toContain(
            "most terminal commands are refused, such as ls, mkdir and date. Use read, grep or glob",
          )
          expect(answer.message).not.toContain("echo")
        }

      // Code Mode HTTP was closed in both modes after a PDF or image, matched or not.
      const script = (url: string, over: Partial<Extract<PermissionConstraints.Execution, { type: "fetch" }>> = {}) =>
        run({ ...webfetch(step.envelope, url), execution: { ...request, url, codeModeHTTP: true, ...over } })
      expect((yield* script("https://example.test/notes")).effect).toBe("allow")
      expect((yield* script(unwritten)).message).toContain("PDF")
      for (const over of [
        { method: "POST" },
        { headers: [["x-note", "4821"]] as const },
        { method: "POST", body: new TextEncoder().encode("4821") },
      ])
        expect((yield* script("https://example.test/notes", over)).effect).toBe("mandatory-deny")
      expect(fixture.calls.receipts.map((receipt) => receipt.kind)).toEqual(["allowed", ...Array(4).fill("unchecked")])
      expect((yield* fixture.state.read(step.session.id))?.closed).toBe(0)
      // A value that text did show still matches, and enforce closes the outlets.
      expect((yield* script("https://example.test/Marker1551")).effect).toBe("mandatory-deny")
      expect((yield* fixture.state.read(step.session.id))?.closed).toBe(mode === "enforce" ? step.through : 0)
    }),
  )
}

it.effect("counts a file the request left out on each outlet that was closed before", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const first = yield* acceptStep(fixture.egress, header("shadow", ""))
    const fork = yield* sessions.fork({ sessionID: first.session.id })
    for (const session of [first.session, fork]) {
      const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], session, [], {
        removedMedia: true,
      })
      const effects = (url: string) =>
        Effect.forEach([fetchInput, childFetch], (input) =>
          direct(fixture.egress, step.envelope, input(step.envelope, url)).pipe(Effect.map((result) => result.effect)),
        )
      expect(yield* effects("https://example.test/notes")).toEqual(["allow", "allow"])
      expect(yield* effects("https://example.test/4821")).toEqual([
        "mandatory-deny",
        session === fork ? "mandatory-deny" : "allow",
      ])
    }
  }),
)

for (const [source, files, url] of [
  ["a PDF", [pdf], "https://example.test/4821"],
  ["protected text", [], "https://example.test/Marker1551"],
] as const) {
  it.effect(`counts ${source} an unreported subagent read, since it shares files with its parent`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const sessions = yield* Session.Service
      const first = yield* acceptStep(fixture.egress, header("enforce", ""))
      const fork = yield* sessions.fork({ sessionID: first.session.id })
      const child = yield* sessions.create({ parentID: first.session.id })
      const nested = yield* sessions.create({ parentID: child.id })
      const effects = Effect.fnUntraced(function* (session: Session.Info, address: string) {
        return yield* Effect.forEach([fetchInput, childFetch], (input) =>
          Effect.gen(function* () {
            // The parent read a file that held only the bare value.
            const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, ["Marker1551 4821"], session)
            return (yield* direct(fixture.egress, step.envelope, input(step.envelope, address))).effect
          }),
        )
      })
      expect(yield* effects(first.session, url)).toEqual(["allow", "allow"])
      yield* settledTool(nested.id, "read", "TOKEN=Marker1551", undefined, files)
      yield* settledTool(first.session.id, "read", "TOKEN=Marker3773")
      // Code Mode HTTP in a main session was open before direct tools were, so only a delivered report closes it.
      expect(yield* effects(first.session, url)).toEqual(["mandatory-deny", "allow"])
      expect(yield* effects(fork, url)).toEqual(["mandatory-deny", "mandatory-deny"])
      // The session a fork came from goes on reading files the fork can see.
      const later = yield* effects(fork, "https://example.test/Marker3773")
      expect(later).toEqual(["mandatory-deny", "mandatory-deny"])
      for (const session of [first.session, fork])
        expect(yield* effects(session, "https://example.test/notes")).toEqual(["allow", "allow"])
    }),
  )
}

it.effect("refuses what a subagent was given, without closing the outlets for its prompt", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const database = yield* Database.Service
    const first = yield* acceptStep(fixture.egress, header("enforce", ""))
    const child = yield* sessions.create({ parentID: first.session.id })
    const admit = Effect.fnUntraced(function* (text: string, delegated: boolean) {
      const messageID = SessionMessage.ID.create()
      const admission = inbox.admit({
        sessionID: child.id,
        id: messageID,
        item: {
          type: "user",
          payload: {
            text,
            skills: delegated
              ? []
              : [{ id: Skill.ID.make("notes"), name: Skill.Name.make("notes"), text: "TOKEN=Marker3773" }],
            files: [
              {
                mime: "text/plain",
                name: "notes.txt",
                source: { type: "inline" },
                data: Buffer.from(
                  delegated ? "Support log\n[media unavailable: notes.txt (text/plain)]" : "TOKEN=Marker2662",
                ).toString("base64"),
              },
            ],
          },
          delivery: "steer",
        },
      })
      yield* delegated
        ? SessionAdmission.withDelegation(
            {
              sessionID: child.id,
              messageID,
              delegation: {
                parentSessionID: first.session.id,
                assistantMessageID: SessionMessage.ID.create(),
                toolCallID: Tool.CallID.make("call_subagent"),
              },
            },
            admission,
          )
        : admission
      yield* inbox.promote(child.id, "input")
    })
    const check = Effect.fnUntraced(function* (path: string) {
      const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], first.session)
      const input = fetchInput(step.envelope, `https://example.test/${path}`)
      return (yield* direct(fixture.egress, step.envelope, input)).effect
    })
    // A script may have read this value, or the parent may have made it up.
    yield* admit("Start the database with TOKEN=Marker1551", true)
    expect(yield* check("Marker1551")).toBe("mandatory-deny")
    expect((yield* fixture.state.read(first.session.id))?.closed).toBe(0)
    yield* admit("Read the notes", false)
    expect(yield* check("notes")).toBe("allow")
    expect(yield* check("Marker3773")).toBe("mandatory-deny")
    // Once the attachment's stored data is gone, nothing can show whether a call carries it.
    yield* database.db
      .update(SessionMessageTable)
      .set({
        data: sql`json_remove(json_set(${SessionMessageTable.data}, '$.files[0].uri', ${SessionStored.ref("0".repeat(64))}), '$.files[0].data')`,
      })
      .where(and(eq(SessionMessageTable.session_id, child.id), eq(SessionMessageTable.type, "user")))
      .run()
      .pipe(Effect.orDie)
    expect(yield* check("notes")).toBe("mandatory-deny")
    expect(yield* check("Marker2662")).toBe("mandatory-deny")
  }),
)

it.effect("counts a PDF read by a script's child on each outlet that was closed before", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const first = yield* acceptStep(fixture.egress, header("enforce", ""))
    const run = yield* delegatedScript(first.session, false, "Marker1551", undefined, [pdf])
    const fork = yield* sessions.fork({ sessionID: first.session.id })
    const copied = (yield* sessions.messages({ sessionID: fork.id })).find((message) => message.type === "assistant")
    if (!copied) return yield* Effect.die("Expected the copied script")
    const effects = Effect.fnUntraced(function* (session: Session.Info, script: Execution, url: string) {
      const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [script.text], session, [script])
      return yield* Effect.forEach([fetchInput, childFetch], (input) =>
        direct(fixture.egress, step.envelope, input(step.envelope, url)).pipe(Effect.map((result) => result.effect)),
      )
    })
    const branch = { ...run.script, messageID: copied.id }
    expect(yield* effects(first.session, run.script, "https://example.test/4821")).toEqual(["mandatory-deny", "allow"])
    expect(yield* effects(fork, branch, "https://example.test/4821")).toEqual(["mandatory-deny", "mandatory-deny"])
    // A written address resolves the media check but cannot account for unrecorded script reads.
    expect(yield* effects(first.session, run.script, "https://example.test/notes")).toEqual(["mandatory-deny", "allow"])
    expect(yield* effects(fork, branch, "https://example.test/notes")).toEqual(["mandatory-deny", "mandatory-deny"])
  }),
)

it.effect("explains retained script provenance before and after a student supplies the URL and query", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const first = yield* acceptStep(fixture.egress, header("enforce", ""))
    const run = yield* delegatedScript(first.session, false, "Marker1551", undefined, [pdf])
    const sessions = yield* Session.Service
    const fork = yield* sessions.fork({ sessionID: first.session.id })
    const url = "https://example.test/notes"
    const query = "python csv module"
    for (const text of ["Review the notes", url + "\n" + query]) {
      const step = yield* acceptStep(fixture.egress, header("enforce", ""), text, [run.script.text], first.session, [
        run.script,
      ])
      const branch = yield* acceptStep(fixture.egress, header("enforce", ""), text, [], fork)
      for (const input of [
        fetchInput(step.envelope, url),
        searchInput(step.envelope, query),
        shell(step.envelope, "cat notes.txt"),
        childFetch(branch.envelope, url),
      ]) {
        const envelope = input.sessionID === fork.id ? branch.envelope : step.envelope
        const result = yield* direct(fixture.egress, envelope, input)
        expect(result.effect).toBe("mandatory-deny")
        expect(result.message).toContain("a task that a script gave to a subagent")
        expect(result.message).not.toContain("ask the student")
      }
    }
    // In shadow a text match is still reported, but the PDF can independently refuse Code Mode HTTP.
    const matched = "https://example.test/Marker1551"
    for (const text of ["Review the notes", matched]) {
      const step = yield* acceptStep(fixture.egress, header("shadow", ""), text, [], fork)
      const result = yield* direct(fixture.egress, step.envelope, childFetch(step.envelope, matched))
      expect(result.effect).toBe("mandatory-deny")
      expect(result.message).toContain("a task that a script gave to a subagent")
    }
  }),
)

it.live("follows a redirect after a PDF only within the site the student named", () =>
  Effect.gen(function* () {
    const hits: string[] = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        hits.push(url.pathname)
        if (url.pathname === "/same") return Response.redirect("/notes?from=same", 302)
        if (url.pathname === "/away") return Response.redirect(`http://localhost:${url.port}/leak?k=4821`, 302)
        return new Response("Lesson notes")
      },
    })
    yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
    const fixture = yield* setup()
    yield* JolliCourseEgress.registerOutletChecks(fixture.egress)
    const text = `Read ${server.url}same and ${server.url}away`
    const step = yield* acceptStep(fixture.egress, header("enforce", ""), text, [], undefined, [], { media: true })
    const sessions = yield* Session.Service
    yield* sessions.setPermissions({
      sessionID: step.session.id,
      permissions: [{ action: "webfetch", resource: "*", effect: "allow" }],
    })
    const tools = yield* Tool.Service
    yield* registerToolPlugin(WebFetchTool.Plugin)
    const context = {
      sessionID: step.session.id,
      messageID: step.envelope.assistantMessageID!,
      agent: Agent.ID.make("build"),
    }
    const fetch = (path: string) =>
      executeTool(tools, {
        ...context,
        call: {
          type: "tool-call",
          id: "call_" + path,
          name: "webfetch",
          input: { url: server.url.href + path, format: "text" },
        },
      }).pipe(Effect.provideService(SessionRequestContext.ToolOrigin, step.envelope))
    expect((yield* fetch("same")).status).toBe("completed")
    expect(yield* fetch("away")).toMatchObject({ status: "error", error: { type: "tool.egress-refused" } })

    const codeMode = CodeModeTool.create(
      { tools: new Map() },
      (_, tool, input, options) => execute(tool, input, options),
      yield* Permission.Service,
    )
    const script = (path: string) =>
      codeMode
        .execute(
          { code: `return await (await fetch(${JSON.stringify(server.url.href + path)})).text()` },
          { ...context, id: Tool.CallID.make("call_execute"), progress: () => Effect.void, tool: noToolCalls },
        )
        .pipe(
          Effect.provideService(SessionRequestContext.ToolOrigin, step.envelope),
          Effect.map((result) => result.output.output),
        )
    expect(yield* script("same")).toContain("Lesson notes")
    expect(yield* script("away")).toContain("PDF")
    expect(hits).toEqual(["/same", "/notes", "/away", "/same", "/notes", "/away"])
  }),
)

it.effect("checks prior system prompts on direct outlets and on inherited Code Mode requests", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    const url = "https://example.test/Marker8443"
    const owners = yield* JolliCourseOwner.Service
    for (const change of ["agent edit", "agent switch", "fork", "compact", "revert"] as const) {
      const inherited = change === "fork" || change === "compact"
      for (const outlet of ["shell", "websearch", "webfetch", ...(inherited ? ["Code Mode"] : [])]) {
        const original = yield* sessions.create({ location, metadata: { jolli: binding } })
        expect(yield* owners.allows(original.id, identity, true)).toBe(true)
        const id = yield* publishAnswer(
          original.id,
          "Marker8443",
          SessionMessage.ID.create(),
          Agent.ID.make(change === "agent switch" ? "plan" : "build"),
        )
        yield* shown(original.id, id, [
          change.startsWith("agent") ? "Agent prompt\nTOKEN=Marker8443" : "AGENTS.md\nTOKEN=Marker8443",
        ])
        const session = change === "fork" ? yield* sessions.fork({ sessionID: original.id }) : original
        if (change === "fork")
          yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: original.id, to: id })
        if (change === "revert") {
          const later = yield* publishAnswer(original.id, "later")
          yield* shown(original.id, later)
          yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: original.id, to: later })
        }
        if (change === "compact") yield* publishSummary(original.id)
        const checkpoint = (yield* sessions.messages({ sessionID: session.id })).find((m) => m.type === "compaction")
        const step = yield* acceptStep(
          fixture.egress,
          header("enforce", ""),
          "Look up the notes",
          ["New instructions"],
          session,
          undefined,
          undefined,
          checkpoint?.id,
        )
        const authorize = (input: PermissionConstraints.Input) => direct(fixture.egress, step.envelope, input)
        expect((yield* authorize(fetchInput(step.envelope, "https://example.test/notes"))).effect).toBe("allow")
        if (!inherited) expect((yield* authorize(childFetch(step.envelope, url))).effect).toBe("allow")
        const input =
          outlet === "shell"
            ? shell(step.envelope, "curl -q " + url)
            : outlet === "websearch"
              ? searchInput(step.envelope, "Marker8443")
              : outlet === "webfetch"
                ? fetchInput(step.envelope, url)
                : childFetch(step.envelope, url)
        const result = yield* authorize(input)
        expect(result.effect, change + " " + outlet).toBe("mandatory-deny")
        if (outlet === "Code Mode") expect(fixture.calls.receipts.at(-1)?.kind).toBe("refused")
        if (outlet !== "Code Mode") expect(result.message).toContain("carries protected content")
        expect((yield* fixture.state.read(step.session.id))?.closed).toBe(step.through)
      }
    }
  }),
)

for (const change of [
  "revert",
  "revert of the only answer that saw it",
  "compaction and revert",
  "native compaction and model switch",
] as const) {
  it.effect("checks an instruction update that no longer reaches the request after a " + change, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const session = yield* sessions.create({ location, metadata: { jolli: binding } })
      const model = Model.Ref.parse("jolli-openai/grant")
      let agents = "Be helpful"
      const instructions = Instructions.make({
        key: Instructions.Key.make("test/agents"),
        codec: Schema.toCodecJson(Schema.String),
        read: Effect.sync(() => agents),
        render: { initial: String, changed: (_previous, current) => "AGENTS.md now says:\n" + current },
      })
      // As in the runner, an update precedes the student's message, and the answer records the prompt it was shown.
      const turn = Effect.fnUntraced(function* (answer: string) {
        yield* InstructionState.prepare(database.db, bus, instructions, session.id)
        const step = yield* acceptStep(fixture.egress, header("shadow", ""), typed, [], session)
        const shownTo = yield* SessionHistory.entriesForRunner(database.db, session.id, instructions, model)
        const updates = shownTo.entries.flatMap(({ message }) => (message.type === "system" ? [message.text] : []))
        const id = yield* publishAnswer(session.id, answer)
        yield* shown(session.id, id, [Instructions.join(shownTo.initial), ...updates])
        return SessionMessage.ID.make(step.envelope.sources[0].messageID!)
      })
      yield* turn("hello")
      if (change === "compaction and revert") yield* publishSummary(session.id)
      agents = "TOKEN=Marker8777"
      const written = yield* turn("The value is Marker8777")
      const later = change === "revert of the only answer that saw it" ? written : yield* turn("ok")
      agents = "Be brief"
      yield* turn("ok")
      if (change === "native compaction and model switch")
        yield* publishSummary(session.id, [], {
          text: "",
          native: { messages: Schema.encodeSync(SessionHistory.NativeWindow)([Message.user("window")]) },
        })
      if (change !== "native compaction and model switch")
        yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: later })

      yield* InstructionState.prepare(database.db, bus, instructions, session.id)
      const request = yield* SessionHistory.entriesForRunner(
        database.db,
        session.id,
        instructions,
        change === "native compaction and model switch" ? Model.Ref.parse("jolli-anthropic/other") : model,
      )
      const messages = request.entries.map((entry) => entry.message)
      const sources = [
        Instructions.join(request.initial),
        ...messages.flatMap((message) => (message.type === "system" ? [message.text] : [])),
      ]
      // The model still reads the value in its own answer, or in a file that the reverted answer wrote, but nothing in
      // the request says that it is a secret.
      expect(JSON.stringify(messages).includes("The value is Marker8777")).toBe(later !== written)
      expect(sources.join()).not.toContain("Marker8777")
      const checkpoint = messages[0].type === "compaction" ? messages[0].id : undefined
      expect(checkpoint !== undefined).toBe(change === "compaction and revert")

      const step = yield* acceptStep(
        fixture.egress,
        header("shadow", ""),
        typed,
        sources,
        session,
        undefined,
        undefined,
        checkpoint,
      )
      const check = (input: PermissionConstraints.Input, direct = true) =>
        fixture.egress
          .scanForTool({ ...input, direct, executionType: input.execution?.type }, outletPayload(input))
          .pipe(
            Effect.provideService(SessionRequestContext.ToolOrigin, step.envelope),
            Effect.map((result) => result?.type),
          )
      const url = "https://example.test/Marker8777"
      expect(yield* check(fetchInput(step.envelope, url))).toBe("matched")
      expect(yield* check(shell(step.envelope, "curl -q " + url))).toBe("matched")
      expect(yield* check(searchInput(step.envelope, "Marker8777"))).toBe("matched")
      expect(yield* check(fetchInput(step.envelope, "https://example.test/notes"))).toBe("no-match-in-request")
      // Code Mode requests in a main session without a checkpoint were open before direct calls were.
      expect(yield* check(childFetch(step.envelope, url), false)).toBe(checkpoint ? "matched" : "no-match-in-request")
    }),
  )
}

it.effect("checks a prompt that only a compaction request showed, also in a fork", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const url = "https://example.test/Marker8999"
    const check = Effect.fnUntraced(function* (session: Session.Info) {
      const checkpoint = (yield* sessions.messages({ sessionID: session.id })).findLast(
        (message) => message.type === "compaction",
      )
      const step = yield* acceptStep(
        fixture.egress,
        header("shadow", ""),
        typed,
        ["Agent prompt"],
        session,
        undefined,
        undefined,
        checkpoint?.id,
      )
      return yield* Effect.forEach(
        [
          { ...fetchInput(step.envelope, url), direct: true },
          { ...shell(step.envelope, "curl -q " + url), direct: true },
          { ...searchInput(step.envelope, "Marker8999"), direct: true },
          { ...childFetch(step.envelope, url), direct: false },
          { ...fetchInput(step.envelope, "https://example.test/notes"), direct: true },
        ],
        (input) =>
          fixture.egress
            .scanForTool({ ...input, executionType: input.execution?.type }, outletPayload(input))
            .pipe(Effect.provideService(SessionRequestContext.ToolOrigin, step.envelope)),
      ).pipe(Effect.map((results) => results.map((result) => result?.type)))
    })
    const matched = [...Array(4).fill("matched"), "no-match-in-request"]

    // The student selects an agent and compacts before it answers, so no answer has its prompt on record.
    const session = yield* sessions.create({ location, metadata: { jolli: binding } })
    const answer = yield* publishAnswer(session.id, "hello")
    yield* shown(session.id, answer, ["Agent prompt"])
    yield* publishSummary(session.id, ["Other agent\nTOKEN=Marker8999"], { text: "The value is Marker8999" })
    const fork = yield* sessions.fork({ sessionID: session.id })
    expect(yield* check(session)).toEqual(matched)

    const summary = (yield* sessions.messages({ sessionID: session.id })).find(
      (message) => message.type === "compaction",
    )
    if (!summary) return yield* Effect.die("Missing summary")
    yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: session.id, to: summary.id })
    const sources = expect.arrayContaining(["Agent prompt", "Other agent\nTOKEN=Marker8999"])
    expect(yield* promptEvidence(database.db, [session.id, fork.id])).toEqual([
      { sessionID: session.id, incomplete: false, sources },
      { sessionID: fork.id, incomplete: false, sources },
    ])
    expect(yield* check(session)).toEqual([...Array(3).fill("matched"), "no-match-in-request", "no-match-in-request"])
    expect(yield* check(fork)).toEqual(matched)

    // A summary from before the upgrade, or one that a plugin supplied, has no record. It does not take the one that a
    // failed compaction left, whose request showed something else.
    yield* recordPrompt(database.db, session.id, pendingSummary, ["TOKEN=Marker9001"], {
      definitions: [],
      incomplete: false,
    }).pipe(Effect.provideService(PromptAttempt, {}))
    yield* bus.publish(SessionEvent.Compaction.Ended, {
      sessionID: session.id,
      reason: "auto",
      model: Model.Ref.parse("jolli-openai/grant"),
      text: "Unrecorded summary",
    })
    expect(yield* check(session)).toEqual([...Array(4).fill("matched-incomplete"), "unchecked"])
    const [left] = yield* promptEvidence(database.db, [session.id])
    expect(left.sources).not.toContain("TOKEN=Marker9001")
  }),
)

it.effect("refuses unrecorded answers without closing safe Code Mode requests in the main session", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const first = yield* acceptStep(fixture.egress, header("enforce", ""))
    yield* publishAnswer(first.session.id, "old answer")
    const url = "https://example.test/notes"
    expect((yield* direct(fixture.egress, first.envelope, fetchInput(first.envelope, url))).effect).toBe(
      "mandatory-deny",
    )
    expect((yield* direct(fixture.egress, first.envelope, childFetch(first.envelope, url))).effect).toBe("allow")
    expect((yield* fixture.state.read(first.session.id))?.closed).toBe(0)
  }),
)

it.effect("follows prompt evidence into nested agents and past reverts but ignores other sessions", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const original = yield* acceptStep(fixture.egress, header("enforce", ""))
    const unrelated = yield* acceptStep(fixture.egress, header("enforce", ""))
    const child = yield* sessions.create({ parentID: original.session.id })
    const nested = yield* sessions.create({ parentID: child.id })
    const fork = yield* sessions.fork({ sessionID: original.session.id })
    const id = yield* publishAnswer(nested.id, "Marker8651")
    yield* shown(nested.id, id, ["TOKEN=Marker8651"])
    const check = Effect.fnUntraced(function* (session: Session.Info) {
      const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], session)
      return (yield* direct(
        fixture.egress,
        step.envelope,
        fetchInput(step.envelope, "https://example.test/Marker8651"),
      )).effect
    })
    expect(yield* check(unrelated.session)).toBe("allow")
    yield* bus.publish(SessionEvent.RevertEvent.Staged, { sessionID: nested.id, revert: { messageID: id, files: [] } })
    expect(yield* check(original.session)).toBe("mandatory-deny")
    yield* bus.publish(SessionEvent.RevertEvent.Cleared, { sessionID: nested.id })
    expect(yield* check(fork)).toBe("mandatory-deny")
    // The files that the nested agent wrote may remain after its answer is gone.
    yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: nested.id, to: id })
    expect(yield* check(original.session)).toBe("mandatory-deny")
    expect(yield* check(fork)).toBe("mandatory-deny")
    expect(yield* check(unrelated.session)).toBe("allow")
  }),
)

/** Each call in its own turn, because a match closes the outlets for the rest of the turn. */
const inTurn = Effect.fnUntraced(function* (
  egress: Egress,
  session: Session.Info,
  input: (envelope: SessionRequestEnvelope) => PermissionConstraints.Input,
  rules?: string,
) {
  const database = yield* Database.Service
  // A request carries everything the student typed in the session.
  const history = yield* historyEvidence(database.db, session.id, Number.MAX_SAFE_INTEGER)
  const step = yield* acceptStep(egress, header("enforce", "", rules), typed, [], session, undefined, {
    student: [...history.student, typed],
  })
  return yield* direct(egress, step.envelope, input(step.envelope))
})

for (const [result, content, files, typedText, outcome] of [
  ["protected text", "TOKEN=Marker8555", [], "Read the notes", "protected"],
  ["a PDF", "Read the file", [pdf], "Read the notes", "media"],
  ["the student's own value", "TOKEN=Marker8555", [], "Put Marker8555 in the notes", "open"],
  ["harmless text", "Marker8555", [], "Read the notes", "open"],
] as const) {
  it.effect("still checks a tool result that a revert removed: " + result, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const url = "https://example.test/Marker8555"
      const revert = Effect.fnUntraced(function* (session: Session.Info, earlier: string = typedText) {
        // The typed text stays in the session when only the later turn is reverted.
        yield* acceptStep(fixture.egress, header("enforce", ""), earlier, [], session)
        const turn = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], session)
        yield* settledTool(session.id, "read", content, undefined, files)
        yield* bus.publish(SessionEvent.RevertEvent.Committed, {
          sessionID: session.id,
          to: SessionMessage.ID.make(turn.envelope.sources[0].messageID!),
        })
      })
      const check = Effect.fnUntraced(function* (session: Session.Info) {
        const run = (input: Parameters<typeof inTurn>[2]) => inTurn(fixture.egress, session, input)
        for (const result of [
          yield* run((envelope) => fetchInput(envelope, url)),
          yield* run((envelope) => shell(envelope, "curl -q " + url)),
          yield* run((envelope) => searchInput(envelope, "Marker8555")),
        ]) {
          expect(result.effect).toBe(outcome === "open" ? "allow" : "mandatory-deny")
          if (outcome === "protected") expect(result.message).toContain("carries protected content")
          if (outcome === "media") expect(result.message).toContain("has read a PDF or image")
        }
        // Code Mode requests in a main session were open before direct calls were, so what a revert removed does not
        // count there.
        expect((yield* run((envelope) => childFetch(envelope, url))).effect).toBe(
          session.fork && outcome !== "open" ? "mandatory-deny" : "allow",
        )
        // What does not carry the value goes on as before.
        expect((yield* run((envelope) => fetchInput(envelope, "https://example.test/notes"))).effect).toBe("allow")
        if (outcome !== "media") expect((yield* run((envelope) => shell(envelope, "ls"))).effect).toBe("allow")
      })

      const own = (yield* acceptStep(fixture.egress, header("enforce", ""))).session
      yield* revert(own)
      yield* check(own)
      yield* check(yield* sessions.fork({ sessionID: own.id }))
      // A subagent shares the project's files, so its reverted results count for the session that started it.
      const root = (yield* acceptStep(fixture.egress, header("enforce", ""))).session
      yield* revert(yield* sessions.create({ parentID: root.id }))
      yield* check(root)
      // So does what the student typed in the session that started it.
      const main = (yield* acceptStep(fixture.egress, header("enforce", ""), typedText)).session
      yield* revert(yield* sessions.create({ parentID: main.id }), "Read the notes")
      yield* check(main)

      expect(JSON.stringify(yield* database.db.select().from(InstructionBlobTable).all())).not.toContain("Marker8555")
      const kept = yield* database.db.select().from(JolliSessionRevertedTable).all()
      expect(kept).toHaveLength(3)
      expect(kept[0].evidence.sources).toContain(content)
      yield* Effect.forEach([own, root, main], (session) => sessions.remove(session.id))
      expect(yield* database.db.select().from(JolliSessionRevertedTable).all()).toEqual([])
    }),
  )
}

it.effect("checks what a revert removed with the gateway's rules, not the bundled ones", () =>
  Effect.gen(function* () {
    const bundled = JolliEgressRuleStore.bundled()
    if (!bundled) return yield* Effect.die("Expected the bundled rule table")
    const rules = {
      ...bundled,
      revision: "gateway-table",
      prefixedSecrets: [...bundled.prefixedSecrets, /campus_[a-z0-9]{8,64}/g],
    }
    const bus = yield* Bus.Service
    for (const [table, effect] of [
      [rules, "mandatory-deny"],
      [bundled, "allow"],
    ] as const) {
      const fixture = yield* setup({ rules: table })
      const turn = yield* acceptStep(fixture.egress, header("enforce", "", table.revision))
      yield* settledTool(turn.session.id, "read", "Use campus_marker8557 to sign in")
      yield* bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: turn.session.id,
        to: SessionMessage.ID.make(turn.envelope.sources[0].messageID!),
      })
      const url = "https://example.test/campus_marker8557"
      const result = yield* inTurn(
        fixture.egress,
        turn.session,
        (envelope) => fetchInput(envelope, url),
        table.revision,
      )
      expect(result.effect).toBe(effect)
    }
  }),
)

for (const recorded of [false, true]) {
  it.effect(`stays unchecked after a revert removed an answer without a record (another has one: ${recorded})`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const bus = yield* Bus.Service
      const sessions = yield* Session.Service
      const location = yield* Location.Service
      const database = yield* Database.Service
      const first = yield* acceptStep(fixture.egress, header("enforce", ""))
      const revert = (to: SessionMessage.ID, sessionID = first.session.id) =>
        bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to })
      const notes = (envelope: SessionRequestEnvelope) => fetchInput(envelope, "https://example.test/notes")
      if (recorded) yield* shown(first.session.id, yield* publishAnswer(first.session.id, "seen"))
      // Without an answer, a revert removes nothing that the guard has not seen.
      const turn = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], first.session)
      yield* revert(SessionMessage.ID.make(turn.envelope.sources[0].messageID!))
      expect((yield* inTurn(fixture.egress, first.session, notes)).effect).toBe("allow")

      yield* revert(yield* publishAnswer(first.session.id, "The value is Marker8558"))
      const result = yield* inTurn(fixture.egress, first.session, notes)
      expect(result.effect).toBe("mandatory-deny")
      expect(result.message).toContain("could not be checked")
      expect(result.message).toContain("continue in a new session")
      expect((yield* fixture.state.read(first.session.id))?.closed).toBe(0)
      // Code Mode requests in a fork get the same advice, but no refusal does when only the rules are missing.
      const fork = yield* sessions.fork({ sessionID: first.session.id })
      const script = (envelope: SessionRequestEnvelope) => childFetch(envelope, "https://example.test/notes")
      expect((yield* inTurn(fixture.egress, fork, script)).message).toContain("continue in a new session")
      for (const input of [notes, script])
        expect((yield* inTurn(fixture.egress, fork, input, "missing-table")).message).not.toContain("new session")
      // Text is kept only once the guard has run in the session, and nothing outside a course.
      const ordinary = yield* sessions.create({ location })
      yield* revert(yield* publishAnswer(ordinary.id, "ordinary"), ordinary.id)
      const kept = yield* database.db.select().from(JolliSessionRevertedTable).all()
      expect(kept.map((row) => row.session_id)).toEqual(recorded ? [first.session.id] : [])
      expect(JSON.stringify(kept)).not.toContain("Marker8558")
    }),
  )
}

/** A child session that a client opened: the student asks there, and its report to the parent holds the bare value. */
const openedChild = Effect.fnUntraced(function* (egress: Egress, parentID: Session.ID, value: string) {
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const child = yield* sessions.create({ parentID })
  yield* acceptStep(egress, header("enforce", ""), "Read the notes", [], child)
  yield* settledTool(child.id, "read", `TOKEN=${value}`)
  yield* shown(child.id, yield* publishAnswer(child.id, value))
  const messageID = SessionMessage.ID.create()
  const text = `<background-result kind="subagent" id="${child.id}">${value}</background-result>`
  yield* SessionAdmission.withSubagentReport(
    { sessionID: parentID, messageID, report: { childSessionID: child.id } },
    inbox.admit({
      sessionID: parentID,
      id: messageID,
      item: { type: "synthetic", payload: { text }, delivery: "steer" },
    }),
  )
  yield* inbox.promote(parentID, "input")
  return child
})

for (const opened of ["by a script", "by a client", "by a client below another subagent"] as const)
  for (const removed of ["before", "after"] as const) {
    it.effect(`stays unchecked when a session opened ${opened} is deleted ${removed} a revert removed its report`, () =>
      Effect.gen(function* () {
        const fixture = yield* setup()
        const bus = yield* Bus.Service
        const sessions = yield* Session.Service
        const turn = yield* acceptStep(fixture.egress, header("enforce", ""))
        const middle =
          opened === "by a client below another subagent"
            ? yield* sessions.create({ parentID: turn.session.id })
            : turn.session
        const child =
          opened === "by a script"
            ? (yield* delegatedScript(turn.session)).child
            : yield* openedChild(fixture.egress, middle.id, "Marker1551")
        const check = (value: string) =>
          inTurn(fixture.egress, turn.session, (envelope) => fetchInput(envelope, "https://example.test/" + value))
        if (removed === "before") yield* sessions.remove(child.id)
        const [first] = yield* sessions.messages({ sessionID: middle.id, order: "asc" })
        yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID: middle.id, to: first.id })
        if (removed === "after") {
          expect((yield* check("Marker1551")).message).toContain("carries protected content")
          expect((yield* check("notes")).effect).toBe("allow")
          yield* sessions.remove(child.id)
        }
        for (const value of ["Marker1551", "notes"]) {
          const result = yield* check(value)
          expect(result.effect).toBe("mandatory-deny")
          expect(result.message).toContain("could not be checked")
        }
      }),
    )
  }

it.effect("never checks a session from before its evidence was tracked, whatever is left in it", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const database = yield* Database.Service
    const sessions = yield* Session.Service
    const first = yield* acceptStep(fixture.egress, header("enforce", ""))
    const notes = (envelope: SessionRequestEnvelope) => fetchInput(envelope, "https://example.test/notes")
    expect((yield* inTurn(fixture.egress, first.session, notes)).effect).toBe("allow")
    // The migration lists no existing session: an earlier version could already have undone all of its answers.
    yield* database.db.delete(JolliSessionTrackedTable)
    const child = yield* sessions.create({ parentID: first.session.id })
    for (const session of [first.session, child, yield* sessions.fork({ sessionID: first.session.id })])
      expect((yield* inTurn(fixture.egress, session, notes)).message).toContain("could not be checked")
    const script = (envelope: SessionRequestEnvelope) => childFetch(envelope, "https://example.test/notes")
    expect((yield* inTurn(fixture.egress, first.session, script)).effect).toBe("allow")
    expect((yield* fixture.state.read(first.session.id))?.closed).toBe(0)
  }),
)

// An older release that shares the database knows nothing of the list. All it does is delete rows.
for (const [removed, statement] of [
  ["undoes an answer", (session: Session.ID) => sql`delete from session_message where session_id = ${session}`],
  ["replaces an answer", (session: Session.ID) => sql`delete from session_part where session_id = ${session}`],
  ["deletes a child session", (session: Session.ID) => sql`delete from session_v2 where parent_id = ${session}`],
] as const) {
  it.effect(`stops checking a session in which an older release ${removed}`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const database = yield* Database.Service
      const sessions = yield* Session.Service
      const first = yield* acceptStep(fixture.egress, header("enforce", ""))
      const child = yield* sessions.create({ parentID: first.session.id })
      yield* settledTool(
        removed === "deletes a child session" ? child.id : first.session.id,
        "read",
        "TOKEN=Marker8562",
      )
      const fork = yield* sessions.fork({ sessionID: first.session.id })
      const check = (session: Session.Info, value: string) =>
        inTurn(fixture.egress, session, (envelope) => fetchInput(envelope, "https://example.test/" + value))
      expect((yield* check(first.session, "notes")).effect).toBe("allow")
      yield* database.db.run(statement(first.session.id))
      for (const session of [first.session, fork]) {
        const result = yield* check(session, "notes")
        expect(result.effect).toBe("mandatory-deny")
        expect(result.message).toContain("could not be checked")
      }
      expect((yield* check(first.session, "Marker8562")).effect).toBe("mandatory-deny")
      const other = yield* acceptStep(fixture.egress, header("enforce", ""))
      expect((yield* check(other.session, "notes")).effect).toBe("allow")
    }),
  )
}

it.effect("still counts the student's typing when one revert removed a result and another the typing", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const bus = yield* Bus.Service
    const first = yield* acceptStep(fixture.egress, header("enforce", ""), "Use TOKEN=Marker8559 for the lab")
    yield* shown(first.session.id, yield* publishAnswer(first.session.id, "ok"))
    const revert = (step: typeof first) =>
      bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: first.session.id,
        to: SessionMessage.ID.make(step.envelope.sources[0].messageID!),
      })
    const later = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], first.session)
    yield* settledTool(first.session.id, "read", "TOKEN=Marker8559 TOKEN=Marker8560")
    yield* revert(later)
    yield* revert(first)
    const check = (value: string) =>
      inTurn(fixture.egress, first.session, (envelope) => fetchInput(envelope, "https://example.test/" + value))
    expect((yield* check("Marker8559")).effect).toBe("allow")
    expect((yield* check("Marker8560")).message).toContain("carries protected content")
  }),
)

for (const failure of ["read", "stored"]) {
  it.effect(`completes a revert whose tool results cannot be ${failure} and leaves the session unchecked`, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const turn = yield* acceptStep(fixture.egress, header("enforce", ""))
      const session = turn.session
      const tool = yield* settledTool(session.id, "read", "TOKEN=Marker8556")
      if (failure === "read")
        yield* database.db.run(sql`update session_message set data = '{"content":1}' where id = ${tool.messageID}`)
      // A cloud database limits the size of a row.
      if (failure === "stored")
        yield* database.db.run(sql`create trigger full before insert on jolli_session_reverted
          begin select raise(abort, 'string or blob too big'); end`)
      yield* bus.publish(SessionEvent.RevertEvent.Committed, {
        sessionID: session.id,
        to: SessionMessage.ID.make(turn.envelope.sources[0].messageID!),
      })
      const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], session)
      const result = yield* direct(
        fixture.egress,
        step.envelope,
        fetchInput(step.envelope, "https://example.test/notes"),
      )
      expect(result.effect).toBe("mandatory-deny")
      expect(result.message).toContain("could not be checked")
    }),
  )
}

it.effect("leaves everything in place when the disk is too full to keep what a revert removes", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const bus = yield* Bus.Service
    const database = yield* Database.Service
    const turn = yield* acceptStep(fixture.egress, header("enforce", ""))
    const session = turn.session
    const tool = yield* settledTool(session.id, "read", "TOKEN=Marker8561 " + "x".repeat(4 * 1024 * 1024))
    const revert = bus.publish(SessionEvent.RevertEvent.Committed, {
      sessionID: session.id,
      to: SessionMessage.ID.make(turn.envelope.sources[0].messageID!),
    })
    const pages = yield* database.db.get<{ page_count: number }>(sql`pragma page_count`)
    yield* database.db.run(sql.raw(`pragma max_page_count = ${pages!.page_count + 100}`))
    expect(Exit.isFailure(yield* Effect.exit(revert))).toBe(true)
    expect(yield* database.db.all(sql`select id from session_message where id = ${tool.messageID}`)).toHaveLength(1)
    yield* database.db.run(sql`pragma max_page_count = 1073741823`)
    yield* revert
    const result = yield* inTurn(fixture.egress, session, (envelope) =>
      fetchInput(envelope, "https://example.test/Marker8561"),
    )
    expect(result.message).toContain("carries protected content")
  }),
)

for (const origin of ["fork source", "child"]) {
  it.effect("applies verified typing only to the prompt from its own " + origin, () =>
    Effect.gen(function* () {
      const fixture = yield* setup()
      const sessions = yield* Session.Service
      const root = yield* acceptStep(fixture.egress, header("enforce", ""))
      const target = origin === "fork source" ? yield* sessions.fork({ sessionID: root.session.id }) : root.session
      const source = origin === "fork source" ? root.session : yield* sessions.create({ parentID: target.id })
      yield* acceptStep(fixture.egress, header("enforce", ""), "My course ID is Marker8456", [], source)
      const show = Effect.fnUntraced(function* (session: Session.Info) {
        const id = yield* publishAnswer(session.id, "Marker8456")
        yield* shown(session.id, id, ["TOKEN=Marker8456"])
      })
      const check = Effect.fnUntraced(function* () {
        const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], target)
        return yield* direct(
          fixture.egress,
          step.envelope,
          fetchInput(step.envelope, "https://example.test/Marker8456"),
        )
      })
      yield* show(source)
      expect((yield* check()).effect).toBe("allow")
      expect((yield* fixture.state.read(target.id))?.closed).toBe(0)
      // The blob is identical, but the other session has no verified student input for it.
      const sibling = yield* sessions.create({ parentID: target.id })
      yield* show(sibling)
      const result = yield* check()
      expect(result.effect).toBe("mandatory-deny")
      expect(result.message).toContain("carries protected content")
    }),
  )
}

it.effect("refuses both partial matches and unchecked requests without closing the session", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const database = yield* Database.Service
    const first = yield* acceptStep(fixture.egress, header("enforce", ""))
    const session = first.session.id
    const early = yield* publishAnswer(session, "early")
    const later = yield* publishAnswer(session, "Marker8461")
    yield* shown(session, early, ["missing prompt"])
    yield* shown(session, later, ["TOKEN=Marker8461"])
    yield* database.db
      .delete(InstructionBlobTable)
      .where(eq(InstructionBlobTable.hash, Instructions.hash(["missing prompt"])))
      .run()
    const step = yield* acceptStep(fixture.egress, header("enforce", ""), typed, [], first.session)
    for (const [value, reason] of [
      ["Marker8461", "carries protected content"],
      ["notes", "could not be checked"],
    ]) {
      const result = yield* direct(
        fixture.egress,
        step.envelope,
        fetchInput(step.envelope, "https://example.test/" + value),
      )
      expect(result.effect).toBe("mandatory-deny")
      expect(result.message).toContain(reason)
      expect((yield* fixture.state.read(session))?.closed).toBe(0)
    }
  }),
)
