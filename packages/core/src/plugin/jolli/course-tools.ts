export * as JolliCourseTools from "./course-tools.js"

import { JolliCourseToolRules } from "@opencode/jolli/course-tools"
import { JolliSources } from "@opencode/jolli/sources"
import { refusalCodeOf } from "@opencode/jolli/refusal"
import type { SessionHooks, SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { define } from "@opencode/plugin/effect/plugin"
import { Session } from "@opencode/schema/session"
import { Tool } from "@opencode/schema/tool"
import { isRecord } from "@opencode/util/record"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Effect, Fiber, Layer, Option } from "effect"
import { HttpClient } from "effect/http"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { Mcp } from "../../mcp/index.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionRequestContext } from "../../session/request-context.js"
import { SessionStore } from "../../session/store.js"
import type { ModelTools } from "../../tool/model-policy.js"
import { McpTool } from "../../tool/mcp.js"
import { JolliAccountMemory } from "./account-memory.js"
import type { AccountIdentity } from "./gateway-auth.js"
import { JolliAuth } from "./auth.js"
import { JolliCourseGuardrails } from "./course-guardrails.js"
import { JolliCourseMcp } from "./course-mcp.js"
import { JolliCourseOwner } from "./course-owner.js"
import { JolliCourseRequest } from "./course-request.js"
import { JolliCourseTaskBinding } from "./course-task-binding.js"
import { JolliCourseToolEvidence } from "./course-tool-evidence.js"
import { JolliCourseToolPolicy } from "./course-tool-policy.js"
import { JolliCredentialLifecycle } from "./credential-lifecycle.js"
import { delegatedInputs } from "./course-delegation.js"
import { JolliHost } from "./host.js"
import { JolliSessionBinding } from "./session-binding.js"

export interface Interface {
  readonly allowed: (sessionID: Session.ID) => Effect.Effect<ReadonlySet<string>>
  readonly place: (sessionID: Session.ID, placement: ModelTools) => Effect.Effect<void>
  readonly context: (event: SessionHooks["context"]) => Effect.Effect<void>
  readonly retry: (event: SessionHooks["retry"]) => Effect.Effect<void>
  readonly before: (event: ToolHooks["execute.before"]) => Effect.Effect<void, Tool.Error>
  readonly after: (event: ToolHooks["execute.after"]) => Effect.Effect<void>
  readonly execute: (
    action: string,
    original: Tool.Info["execute"],
    input: unknown,
    call: Tool.Context,
  ) => Effect.Effect<Tool.Result, Tool.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseTools") {}

const refused = () => new Tool.Error({ message: "Course tool requires a valid session course and assistant binding." })

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const flags = yield* Flag.Service
    const store = yield* SessionStore.Service
    const database = yield* Database.Service
    const auth = yield* JolliAuth.Service
    const memory = yield* JolliAccountMemory.Service
    const requestAccounts = new WeakMap<SessionRequestEnvelope, AccountIdentity>()
    const owners = yield* JolliCourseOwner.Service
    const mcp = yield* Mcp.Service
    const courseMcp = yield* JolliCourseMcp.Service
    const tasks = yield* JolliCourseTaskBinding.Service
    const host = yield* JolliHost.Service
    const http = yield* HttpClient.HttpClient
    const pages = JolliCourseToolRules.pagination()
    const guardrails = yield* JolliCourseGuardrails.make({
      auth: {
        localRequest: () =>
          auth.localRequest().pipe(
            Effect.map((value) => value?.request),
            Effect.orElseSucceed(() => undefined),
          ),
        request: () =>
          auth.request().pipe(
            Effect.map((value) => value?.request),
            Effect.orElseSucceed(() => undefined),
          ),
      },
      cache: host.catalog,
      http: Layer.succeed(HttpClient.HttpClient, http),
    })
    const enabled = Effect.gen(function* () {
      return (yield* flags.enabled("jolli_login")) && (yield* flags.enabled("jolli_session"))
    })
    const allowed = Effect.fn("JolliCourseTools.allowed")(function* (sessionID: Session.ID) {
      if (!(yield* enabled)) return new Set<string>()
      const binding = yield* JolliSessionBinding.read(store, sessionID)
      if (binding.type !== "course") return new Set<string>()
      const seen = new Set<Session.ID>()
      let root = yield* store.get(sessionID)
      while (root?.parentID) {
        if (seen.has(root.id)) return new Set<string>()
        seen.add(root.id)
        root = yield* store.get(root.parentID)
      }
      const taskSession = root !== undefined && (yield* tasks(root.id)) !== undefined
      const withheld = JolliSources.withheldCourseTools({
        bound: true,
        includeAssignments: yield* guardrails.assignmentsIncluded(binding.selection),
        taskSession,
      })
      return new Set(JolliSources.COURSE_TOOLS.filter((name) => !withheld.includes(name)))
    })
    const authorize = Effect.fn("JolliCourseTools.authorize")(function* (
      action: string,
      call: Pick<Tool.Context, "sessionID" | "messageID" | "codemode" | "automation">,
    ) {
      if (call.codemode || call.automation || !(yield* courseMcp.owned)) return yield* refused()
      const envelope = yield* SessionRequestContext.ToolOrigin
      if (!envelope || envelope.session.id !== call.sessionID || envelope.assistantMessageID !== call.messageID)
        return yield* refused()
      const identity = JolliCourseRequest.accepted(envelope)
      if (!identity || !(yield* owners.allows(call.sessionID, identity))) return yield* refused()
      yield* auth.assertCurrent(identity).pipe(Effect.mapError(() => refused()))
      if (JolliCredentialLifecycle.key(yield* auth.current()) !== JolliCredentialLifecycle.key(identity))
        return yield* refused()
      if (!(yield* allowed(call.sessionID)).has(action)) return yield* refused()
      return identity
    })
    type MemberRead = {
      readonly account: string
      readonly turn: string
      readonly read: Effect.Effect<JolliCourseToolRules.MemberDefinition | undefined>
      failedAt?: number
    }
    const members = new Map<Session.ID, MemberRead>()
    const memberDefinition = Effect.fn("JolliCourseTools.memberDefinition")(function* (event: SessionHooks["context"]) {
      const identity = event.envelope && JolliCourseRequest.accepted(event.envelope)
      const account = identity ?? (yield* auth.current().pipe(Effect.orElseSucceed(() => undefined)))
      if (!account || !(yield* owners.allows(event.sessionID, account)) || !(yield* courseMcp.owned)) return
      if (
        !(yield* auth.assertCurrent(account).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ))
      )
        return
      if (JolliCredentialLifecycle.key(yield* auth.current()) !== JolliCredentialLifecycle.key(account)) return
      const binding = yield* JolliSessionBinding.read(store, event.sessionID)
      if (binding.type !== "course") return
      const delegated = event.envelope ? yield* delegatedInputs(database.db, event.envelope) : []
      const source = event.envelope?.sources.findLast(
        (source) => source.origin === "interactive" || delegated.some((item) => item.messageID === source.messageID),
      )
      const latest =
        source?.messageID ?? (yield* SessionAdmission.latestInteractive(database.db, event.sessionID))?.messageID
      const turn = latest ?? event.envelope?.requestID ?? "unknown"
      const accountKey = JolliCredentialLifecycle.key(account) ?? "signed-out"
      const previous = members.get(event.sessionID)
      if (previous?.account === accountKey && previous.turn === turn)
        return yield* Fiber.join(yield* previous.read.pipe(Effect.forkIn(scope)))
      const now = yield* Clock.currentTimeMillis
      const resting =
        previous?.account === accountKey && previous.failedAt !== undefined && now - previous.failedAt < 10_000
      const read = Effect.gen(function* () {
        if (resting) return
        const listed = (yield* mcp.tools()).find(
          (tool) => tool.server === "jolliedu" && tool.name === "get_course_members",
        )
        if (!listed || !("describeOnly" in JolliCourseToolRules.properties(listed.inputSchema))) return
        const result = yield* mcp.callTool({
          server: "jolliedu",
          name: "get_course_members",
          sessionID: event.sessionID,
          args: {
            courseId: binding.target.courseId,
            assistantId: binding.target.assistantId,
            ...("sessionId" in JolliCourseToolRules.properties(listed.inputSchema)
              ? { sessionId: event.sessionID }
              : {}),
            describeOnly: true,
          },
        })
        if (result.isError) return
        yield* auth.assertCurrent(account)
        if (JolliCredentialLifecycle.key(yield* auth.current()) !== accountKey) return
        const text = JolliSources.firstText(result)
        return text === undefined ? undefined : Option.getOrUndefined(JolliCourseToolRules.decodeMemberDefinition(text))
      }).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => undefined),
        Effect.tap((definition) =>
          Effect.gen(function* () {
            const entry = members.get(event.sessionID)
            if (!resting && !definition && entry?.account === accountKey && entry.turn === turn)
              entry.failedAt = yield* Clock.currentTimeMillis
          }),
        ),
      )
      const cached = yield* Effect.cached(read)
      const entry: MemberRead = {
        account: accountKey,
        turn,
        read: cached,
        ...(resting ? { failedAt: previous.failedAt } : {}),
      }
      members.delete(event.sessionID)
      members.set(event.sessionID, entry)
      if (members.size > 256) {
        const oldest = members.keys().next()
        if (!oldest.done) members.delete(oldest.value)
      }
      return yield* Fiber.join(yield* cached.pipe(Effect.forkIn(scope)))
    })
    return Service.of({
      allowed,
      place: Effect.fn("JolliCourseTools.place")(function* (sessionID, placement) {
        const binding = yield* JolliSessionBinding.read(store, sessionID)
        if (binding.type === "course" && (yield* enabled)) yield* courseMcp.ensure(sessionID)
        const names = yield* allowed(sessionID)
        for (const tool of yield* mcp.tools()) {
          if (tool.server !== "jolliedu") continue
          const name = `jolliedu_${tool.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`
          if (names.has(name)) placement.direct.add(name)
          else placement.hidden.add(name)
        }
      }),
      context: Effect.fn("JolliCourseTools.context")(function* (event) {
        if (!(yield* enabled)) return
        const account = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
        if (account && event.envelope) requestAccounts.set(event.envelope, account)
        const visible = event.tools[JolliSources.MEMBERS_TOOL]
        if (visible) {
          const definition = (yield* memberDefinition(event)) ?? JolliCourseToolRules.SUMMARY_MEMBER_DEFINITION
          visible.description = definition.description
          visible.input = structuredClone(definition.parameters)
        }
        Object.entries(event.tools).forEach(([name, tool]) => {
          if (!JolliCourseToolRules.COURSE_TOOL_IDS.has(name)) return
          const projected = JolliCourseToolRules.projectDefinition(name, tool.description, tool.input)
          tool.description = projected.description
          tool.input = projected.input
        })
      }),
      retry: Effect.fn("JolliCourseTools.retry")(function* (event) {
        if (
          !(yield* enabled) ||
          event.envelope?.kind !== "primary" ||
          !event.envelope ||
          event.envelope.session.id !== event.sessionID ||
          refusalCodeOf(event.error.response?.body) !== "assistant_closed"
        )
          return
        const account = requestAccounts.get(event.envelope)
        const current = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
        if (
          !account ||
          JolliCredentialLifecycle.key(account) !== JolliCredentialLifecycle.key(current) ||
          !(yield* owners.allows(event.sessionID, account))
        )
          return
        const binding = yield* JolliSessionBinding.read(store, event.sessionID)
        if (binding.type === "course") memory.closedAssistants.record(binding.selection.assistantId)
      }),
      before: Effect.fn("JolliCourseTools.before")(function* (event) {
        if (!JolliCourseToolRules.COURSE_TOOL_IDS.has(event.tool)) return
        yield* authorize(event.tool, event)
        if (!isRecord(event.input))
          return yield* new Tool.Error({ message: "Course tool arguments must be an object." })
        const binding = yield* JolliSessionBinding.read(store, event.sessionID)
        if (binding.type !== "course") return yield* refused()
        // The registered snapshot owns validation; a concurrent relist cannot change this call's schema.
        const args = JolliCourseToolRules.inject(event.input, binding.target, event.sessionID, event.info?.input)
        event.input = args
        const failure = pages.check(event.sessionID, event.tool, args, event.info?.input)
        if (failure) return yield* new Tool.Error({ message: failure })
      }),
      after: Effect.fn("JolliCourseTools.after")(function* (event) {
        if (!JolliCourseToolRules.COURSE_TOOL_IDS.has(event.tool)) return
        if (event.status === "completed" && isRecord(event.input)) {
          pages.record(event.sessionID, event.tool, event.input, event.result)
          const evidence = JolliCourseToolEvidence.capture(event.tool, event.id, event.result)
          if (evidence)
            event.result = {
              ...event.result,
              metadata: {
                ...event.result.metadata,
                jolliEvidence: evidence,
              },
            }
        }
        yield* Effect.logInfo("jolli course tool", {
          "session.id": event.sessionID,
          tool: event.tool,
          failed: event.status === "error",
        })
      }),
      execute: Effect.fn("JolliCourseTools.execute")(function* (action, original, input, call) {
        const identity = yield* authorize(action, call)
        const valid = Effect.gen(function* () {
          if (!(yield* courseMcp.owned) || !(yield* owners.allows(call.sessionID, identity))) return false
          const current = yield* auth.assertCurrent(identity).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
          return (
            current &&
            JolliCredentialLifecycle.key(yield* auth.current()) === JolliCredentialLifecycle.key(identity) &&
            (yield* allowed(call.sessionID)).has(action)
          )
        })
        const result = yield* original(input, call).pipe(
          Effect.provideService(JolliCourseToolPolicy.Current, { action, sessionID: call.sessionID, valid }),
        )
        if (!(yield* valid)) return yield* refused()
        return result
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Flag.node,
    SessionStore.node,
    Database.node,
    JolliAuth.node,
    JolliAccountMemory.node,
    JolliCourseOwner.node,
    Mcp.node,
    JolliCourseMcp.node,
    McpTool.node,
    JolliCourseTaskBinding.node,
    JolliHost.node,
    httpClient,
  ],
})

export const Plugin = define({
  id: "jolli.course-tools",
  effect: Effect.fn("JolliCourseTools.Plugin")(function* (ctx) {
    const service = yield* Service
    // The wrapper must remain after MCP's stable transform on every subsequent registry reload.
    const mcpTools = yield* McpTool.Service
    yield* mcpTools.ready
    yield* ctx.session.hook("context", service.context)
    yield* ctx.session.hook("retry", service.retry)
    yield* ctx.tool.hook("execute.before", service.before)
    yield* ctx.tool.hook("execute.after", service.after)
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.gen(function* () {
        const permit = yield* JolliCourseToolPolicy.Current
        if (
          event.effect === "ask" &&
          permit?.sessionID === event.sessionID &&
          permit.action === event.action &&
          (yield* permit.valid)
        )
          event.effect = "allow"
      }),
    )
    yield* ctx.tool
      .transform((editor) => {
        editor
          .list()
          .filter((tool) => JolliCourseToolRules.COURSE_TOOL_IDS.has(tool.id))
          .forEach((entry) => {
            editor.update(entry.id, (tool) => {
              const original = tool.execute
              tool.execute = (input, call) => service.execute(entry.id, original, input, call)
            })
          })
      })
      .pipe(Effect.orDie)
  }),
})
