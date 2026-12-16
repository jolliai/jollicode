import { expect } from "bun:test"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Agent } from "@opencode/schema/agent"
import { CodeModeTool } from "@opencode/core/codemode/tool"
import { Database } from "@opencode/core/database/database"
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
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionRequestContext } from "@opencode/core/session/request-context"
import { Credential } from "@opencode/core/credential"
import { Tool } from "@opencode/core/tool"
import { execute } from "@opencode/core/tool/runtime"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Deferred, Effect, Fiber, Layer, type Duration } from "effect"
import { TestClock } from "effect/testing"
import { outletPayload } from "../../../src/plugin/jolli/course-egress-evidence.js"
import { compileDeviceSet } from "../../../src/plugin/jolli/egress-data-rules.js"
import type { DeviceSetOutcome, SessionMode } from "../../../src/plugin/jolli/egress-rule-store.js"
import type { AccountIdentity, ManagedGatewayAuth } from "../../../src/plugin/jolli/gateway-auth.js"
import { testEffect } from "../../lib/effect.js"
import { permissionService } from "../../lib/permission.js"
import { noToolCalls } from "../../lib/tool.js"
import { makePluginTestLayer } from "../fixture.js"

const it = testEffect(makePluginTestLayer(undefined, undefined, [Isolation.node.replace(Isolation.testLayer(true))]))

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
  /** Whether the opt-in `jolli_course_egress` trial is on; every other flag is. */
  readonly trial?: boolean
}

/** The course egress service over the real session tables, with a host that serves the fixture's rules. */
const setup = Effect.fnUntraced(function* (fixture: Fixture = {}) {
  const host = yield* JolliHost.Service
  const database = yield* Database.Service
  const rules = JolliEgressRuleStore.bundled()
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
      enabled: (key) => Effect.succeed(key !== "jolli_course_egress" || fixture.trial !== false),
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
) {
  const sessions = yield* Session.Service
  const inbox = yield* SessionInbox.Service
  const owners = yield* JolliCourseOwner.Service
  const location = yield* Location.Service
  const session = yield* sessions.create({ location: { directory: location.directory }, metadata: { jolli: binding } })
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
  yield* egress.accepted({
    envelope,
    identity,
    course: binding,
    gatewayRequestID: "attempt:0",
    header,
    evidence: { student: [text], sources, incomplete: false },
    live: Effect.succeed(true),
    childReceipts: true,
  })
  return { envelope, session, through: admitted.sequence }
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
): PermissionConstraints.Input => ({
  sessionID: envelope.session.id as PermissionConstraints.Input["sessionID"],
  action: "shell",
  resources: [command],
  source: { type: "tool", messageID: envelope.assistantMessageID!, id: Tool.CallID.make("call_shell") },
  execution: { type: "shell", command, program },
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
      type: "unchecked",
    })

    // Outside the opt-in trial a headerless step is not bound, so it costs no lookup.
    const release = yield* setup({
      trial: false,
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

it.effect("refuses a subagent step's match without closing the session it cannot watermark", () =>
  Effect.gen(function* () {
    const fixture = yield* setup()
    const parent = yield* acceptStep(fixture.egress, header("off"))
    const sessions = yield* Session.Service
    const inbox = yield* SessionInbox.Service
    const child = yield* sessions.create({ parentID: parent.session.id })
    const inputID = SessionMessage.ID.create()
    const text = "Find the lecture notes"
    yield* SessionAdmission.withDelegation(
      {
        sessionID: child.id,
        messageID: inputID,
        delegation: {
          parentSessionID: parent.session.id,
          assistantMessageID: parent.envelope.assistantMessageID!,
          toolCallID: Tool.CallID.make("call_task"),
        },
      },
      inbox.admit({ sessionID: child.id, id: inputID, item: { type: "user", payload: { text }, delivery: "steer" } }),
    )
    yield* inbox.promote(child.id, "input")
    const admitted = (yield* SessionAdmission.snapshot(child.id)).find((item) => item.messageID === inputID)
    if (!admitted) return yield* Effect.die("Expected the delegated admission")
    const envelope: SessionRequestEnvelope = {
      requestID: `request-${child.id}`,
      kind: "primary",
      step: 0,
      attempt: 1,
      assistantMessageID: SessionMessage.ID.create(),
      session: { id: child.id, parentID: child.parentID, location: child.location, metadata: child.metadata },
      sources: [{ messageID: inputID, role: "user", texts: [text], origin: "agent", sequence: admitted.sequence }],
    }
    yield* fixture.egress.accepted({
      envelope,
      identity,
      course: binding,
      gatewayRequestID: "attempt:0",
      header: header("off"),
      evidence: { student: [], sources: [], incomplete: false },
      live: Effect.succeed(true),
      childReceipts: true,
    })
    expect((yield* fixture.egress.forStep(envelope))?.through).toBe(0)
    expect(yield* scan(fixture.egress, envelope, webfetch(envelope, "https://example.test/notes"))).toEqual({
      type: "off",
      mode: "off",
    })
    // A delegated step has no student input of its own to close the outlets through, so the match leaves the call
    // unchecked: a Code Mode request is still refused, with the generic message.
    expect(yield* scan(fixture.egress, envelope, webfetch(envelope, "https://example.test/?q=N4821930"))).toEqual({
      type: "unchecked",
      mode: "off",
    })
    expect((yield* fixture.state.read(child.id))?.closed ?? 0).toBe(0)
    // The grant the gateway issued for the parent covers its subagent's download.
    expect(fixture.calls.deviceSets.at(-1)?.session).toEqual({ session: parent.session.id, space: 7, agent: 8 })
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
