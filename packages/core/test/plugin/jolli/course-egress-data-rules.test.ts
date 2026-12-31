import { expect } from "bun:test"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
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
import { Skill } from "@opencode/schema/skill"
import { execute } from "@opencode/core/tool/runtime"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Deferred, Effect, Fiber, Layer, type Duration } from "effect"
import { TestClock } from "effect/testing"
import { and, eq, sql } from "drizzle-orm"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import type { Evidence, Execution } from "../../../src/plugin/jolli/course-egress-evidence.js"
import { SessionAdmissionTable, SessionMessageTable } from "../../../src/session/sql.js"
import { SessionStored } from "../../../src/session/stored.js"
import { outletPayload } from "../../../src/plugin/jolli/course-egress-evidence.js"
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
  previous?: Session.Info,
  executions?: ReadonlyArray<Execution>,
  unread?: Pick<Evidence, "media" | "removedMedia" | "web">,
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
    evidence: { student: [text], sources, incomplete: false, executions, ...unread },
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

for (const mode of ["off", "shadow", "enforce"]) {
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
            watermarks: parent.watermarks,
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
        header: header(mode),
        evidence: { student: [], sources: ["TOKEN=Marker1001 TOKEN=Marker1551"], incomplete: false },
        live: Effect.succeed(true),
        childReceipts: true,
      })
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
    const inactive = yield* setup({ trial: false })
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* JolliCourseEgress.registerOutletChecks(inactive.egress)
        expect(yield* commands(good.envelope)).toEqual(blocked)
      }),
    )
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
        expect(yield* intact(outlet(clean), clean)).toBe("allow")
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
        // Both candidates are intact, so unrelated requests stay available.
        expect(yield* effect("https://example.test/notes")).toBe("allow")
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
const typed = "Compare https://example.test/notes with my file, then search for python csv module"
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
      expect((yield* run(searchInput(step.envelope, "Python CSV module"))).effect).toBe("allow")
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
                data: Buffer.from(delegated ? "Notes" : "TOKEN=Marker2662").toString("base64"),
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
    for (const [session, script] of [
      [first.session, run.script],
      [fork, branch],
    ] as const)
      expect(yield* effects(session, script, "https://example.test/notes")).toEqual(["allow", "allow"])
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
