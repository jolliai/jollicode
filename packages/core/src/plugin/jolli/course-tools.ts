export * as JolliCourseTools from "./course-tools.js"

import { JolliCourseToolRules } from "@opencode/jolli/course-tools"
import { JolliSources } from "@opencode/jolli/sources"
import { refusalCodeOf } from "@opencode/jolli/refusal"
import type { SessionHooks, SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { define } from "@opencode/plugin/effect/plugin"
import { Session } from "@opencode/schema/session"
import { isRecord } from "@opencode/util/record"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Clock, Context, Effect, Fiber, Layer, Option } from "effect"
import { HttpClient } from "effect/http"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { Mcp } from "../../mcp/index.js"
import { McpBuiltin } from "../../mcp/builtin.js"
import { PermissionConstraints } from "../../permission/constraints.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionRequestContext } from "../../session/request-context.js"
import { SessionStore } from "../../session/store.js"
import { Tool } from "../../tool.js"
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
  readonly place: (
    sessionID: Session.ID,
    placement: ModelTools,
    create?: McpTool.Interface["session"],
  ) => Effect.Effect<Tool.Policy>
  readonly context: (event: SessionHooks["context"]) => Effect.Effect<void>
  readonly admit: (event: SessionHooks["experimental.request.admit"]) => Effect.Effect<void>
  readonly retry: (event: SessionHooks["retry"]) => Effect.Effect<void>
  readonly before: (event: ToolHooks["execute.before"]) => Effect.Effect<void, Tool.Error>
  readonly after: (event: ToolHooks["execute.after"]) => Effect.Effect<void>
  readonly execute: (
    action: string,
    original: Tool.Info["execute"],
    input: unknown,
    call: Tool.Context,
    schema?: unknown,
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
    const admittedAccounts = new WeakMap<SessionRequestEnvelope, AccountIdentity>()
    const owners = yield* JolliCourseOwner.Service
    const mcp = yield* Mcp.Service
    const courseMcp = yield* JolliCourseMcp.Service
    const tasks = yield* JolliCourseTaskBinding.Service
    const host = yield* JolliHost.Service
    const http = yield* HttpClient.HttpClient
    const pages = JolliCourseToolRules.pagination()
    const citations = yield* JolliCourseToolEvidence.citationSwitch()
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
      if (binding.type === "ordinary") return new Set<string>(JolliCourseToolRules.ACCOUNT_TOOLS)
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
      return new Set([
        ...JolliSources.COURSE_TOOLS.filter((name) => !withheld.includes(name)),
        ...JolliCourseToolRules.ACCOUNT_TOOLS,
      ])
    })
    const authorize = Effect.fn("JolliCourseTools.authorize")(function* (
      action: string,
      call: Pick<Tool.Context, "sessionID" | "messageID" | "codemode" | "automation">,
    ) {
      if (call.automation || !(yield* courseMcp.owned)) return yield* refused()
      const envelope = yield* SessionRequestContext.ToolOrigin
      if (!envelope || envelope.session.id !== call.sessionID || envelope.assistantMessageID !== call.messageID)
        return yield* refused()
      const binding = yield* JolliSessionBinding.read(store, call.sessionID)
      if (binding.type !== "course" && binding.type !== "ordinary") return yield* refused()
      if (binding.type === "course" && call.codemode && action !== JolliSources.MEMBERS_TOOL) return yield* refused()
      const identity =
        binding.type === "course" ? JolliCourseRequest.accepted(envelope) : admittedAccounts.get(envelope)
      if (!identity || (binding.type === "course" && !(yield* owners.allows(call.sessionID, identity))))
        return yield* refused()
      yield* auth.assertCurrent(identity).pipe(Effect.mapError(() => refused()))
      if (JolliCredentialLifecycle.key(yield* auth.current()) !== JolliCredentialLifecycle.key(identity))
        return yield* refused()
      const step = JolliCourseToolPolicy.of(envelope)
      if (
        step?.key &&
        (binding.type !== "course" ||
          step.key !== JolliCourseMcp.directoryKey(identity, call.sessionID, binding.selection))
      )
        return yield* refused()
      // Placement limits this step. Recheck mutable policy without relisting its pinned connectors.
      if (step && !step.allowed.has(action)) return yield* refused()
      if (step?.connectors.has(action)) {
        if (!step.key || !(yield* enabled)) return yield* refused()
        return identity
      }
      if (!(yield* allowed(call.sessionID)).has(action)) return yield* refused()
      return identity
    })
    const prepare = Effect.fn("JolliCourseTools.prepare")(function* (
      action: string,
      input: unknown,
      call: Pick<Tool.Context, "sessionID" | "messageID" | "codemode" | "automation">,
      schema?: unknown,
    ) {
      const identity = yield* authorize(action, call)
      if (!isRecord(input)) return yield* new Tool.Error({ message: "Course tool arguments must be an object." })
      const binding = yield* JolliSessionBinding.read(store, call.sessionID)
      if (binding.type !== "course" && binding.type !== "ordinary") return yield* refused()
      // The registered snapshot owns validation; a concurrent relist cannot change this call's schema.
      const args =
        JolliCourseToolRules.COURSE_TOOL_IDS.has(action) && binding.type === "course"
          ? JolliCourseToolRules.inject(input, binding.target, call.sessionID, schema)
          : { ...input }
      const failure = pages.check(call.sessionID, action, args, schema)
      if (failure) return yield* new Tool.Error({ message: failure })
      return { identity, binding, args }
    })
    type MemberRead = {
      readonly account: string
      readonly turn: string
      readonly read: Effect.Effect<JolliCourseToolRules.MemberDefinition | undefined>
      failedAt?: number
    }
    const members = new Map<Session.ID, MemberRead>()
    const memberDefinition = Effect.fn("JolliCourseTools.memberDefinition")(function* (
      event: Pick<SessionHooks["context"], "sessionID" | "experimental">,
    ) {
      const envelope = event.experimental?.envelope
      const current = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
      if (!current) {
        members.delete(event.sessionID)
        return
      }
      const account = (envelope && JolliCourseRequest.accepted(envelope)) ?? current
      const accountKey = JolliCredentialLifecycle.key(account) ?? "signed-out"
      if (
        JolliCredentialLifecycle.key(current) !== accountKey ||
        !(yield* auth.assertCurrent(account).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ))
      ) {
        members.delete(event.sessionID)
        return
      }
      if (!(yield* owners.allows(event.sessionID, account)) || !(yield* courseMcp.owned)) return
      const binding = yield* JolliSessionBinding.read(store, event.sessionID)
      if (binding.type !== "course") return
      const valid = Effect.gen(function* () {
        yield* auth.assertCurrent(account)
        if (JolliCredentialLifecycle.key(yield* auth.current()) !== accountKey) return false
        if (!(yield* owners.allows(event.sessionID, account))) return false
        const current = yield* JolliSessionBinding.read(store, event.sessionID)
        return (
          current.type === "course" &&
          current.target.courseId === binding.target.courseId &&
          current.target.assistantId === binding.target.assistantId
        )
      }).pipe(Effect.orElseSucceed(() => false))
      const delegated = envelope ? yield* delegatedInputs(database.db, envelope) : []
      const source = envelope?.sources.findLast(
        (source) => source.origin === "interactive" || delegated.some((item) => item.messageID === source.messageID),
      )
      const latest =
        source?.messageID ?? (yield* SessionAdmission.latestInteractive(database.db, event.sessionID))?.messageID
      const turn = latest ?? envelope?.requestID ?? "unknown"
      const previous = members.get(event.sessionID)
      if (previous?.account === accountKey && previous.turn === turn) {
        const definition = yield* Fiber.join(yield* previous.read.pipe(Effect.forkIn(scope)))
        return (yield* valid) ? definition : undefined
      }
      const now = yield* Clock.currentTimeMillis
      const resting =
        previous?.account === accountKey && previous.failedAt !== undefined && now - previous.failedAt < 10_000
      const read = Effect.gen(function* () {
        if (resting) return
        const listed = (yield* mcp.tools()).find(
          (tool) => tool.server === "jolliedu" && tool.name === "get_course_members",
        )
        if (!listed) return "failed" as const
        if (!("describeOnly" in JolliCourseToolRules.properties(listed.inputSchema))) {
          yield* Effect.logWarning("Jolli: course member definitions do not support describeOnly")
          return
        }
        const result = yield* mcp
          .callTool({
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
          .pipe(
            Effect.provideService(McpBuiltin.Invocation, {
              server: "jolliedu",
              action: JolliSources.MEMBERS_TOOL,
              sessionID: event.sessionID,
              valid,
            }),
          )
        if (result.isError) return "failed" as const
        if (!(yield* valid)) return
        const text = JolliSources.firstText(result)
        const definition =
          text === undefined ? undefined : Option.getOrUndefined(JolliCourseToolRules.decodeMemberDefinition(text))
        if (!definition) yield* Effect.logWarning("Jolli: course member definition response is unsupported")
        return definition
      }).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => "failed" as const),
        Effect.tap((result) =>
          Effect.gen(function* () {
            const entry = members.get(event.sessionID)
            if (result === "failed" && entry?.account === accountKey && entry.turn === turn)
              entry.failedAt = yield* Clock.currentTimeMillis
          }),
        ),
        Effect.map((result) => (result === "failed" ? undefined : result)),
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
      const definition = yield* Fiber.join(yield* cached.pipe(Effect.forkIn(scope)))
      return (yield* valid) ? definition : undefined
    })
    const service: Interface = Service.of({
      allowed,
      place: Effect.fn("JolliCourseTools.place")(function* (sessionID, placement, create) {
        const binding = yield* JolliSessionBinding.read(store, sessionID)
        const names = yield* allowed(sessionID)
        if (binding.type === "course" && names.size && (yield* flags.enabled("jolli_course_egress"))) {
          // Full Code Mode hides these for its programs' shell and `fetch`, which course sessions refuse or restrict.
          for (const name of ["webfetch", "grep", "glob"]) {
            placement.hidden.delete(name)
            placement.direct.add(name)
          }
          placement.direct.add("shell")
          if (!placement.hidden.has("websearch")) placement.direct.add("websearch")
        }
        const session = new Map<string, Tool.Info>()
        const directory =
          binding.type === "course" && names.size
            ? yield* courseMcp.ensure(sessionID).pipe(
                Effect.andThen(() => (create ? courseMcp.directory(sessionID) : Effect.undefined)),
                Effect.timeoutOption("5 seconds"),
                Effect.map(Option.getOrUndefined),
              )
            : undefined
        if (directory && create) {
          for (const tool of directory.tools) {
            const action = McpTool.name(tool.server, tool.name)
            const info = create(tool, directory.invalidate)
            if (!info) {
              yield* Effect.logWarning("Skipping invalid Jolli connector definition", { action })
              continue
            }
            session.set(action, {
              ...info,
              execute: (input, call) => service.execute(action, info.execute, input, call, info.input),
            })
            names.add(action)
          }
        }
        if (binding.type === "course") names.forEach((name) => placement.direct.add(name))
        const policy: Tool.Policy = {
          session,
          direct: placement.direct,
          ...(names.has(JolliSources.MEMBERS_TOOL) && {
            alsoInCodeMode: new Map([
              [
                JolliSources.MEMBERS_TOOL,
                memberDefinition({ sessionID }).pipe(
                  Effect.map((result) => {
                    const definition = result ?? JolliCourseToolRules.SUMMARY_MEMBER_DEFINITION
                    return JolliCourseToolRules.projectDefinition(
                      JolliSources.MEMBERS_TOOL,
                      definition.description,
                      definition.parameters,
                    )
                  }),
                ),
              ],
            ]),
          }),
          // Match the snapshot's actual tools, including tools attached or relisted after preparation.
          hidden: {
            has: (name) =>
              placement.hidden.has(name) || (name.startsWith(JolliSources.COURSE_TOOL_PREFIX) && !names.has(name)),
          },
        }
        JolliCourseToolPolicy.remember(policy, {
          allowed: names,
          key: directory?.key,
          connectors: new Set(session.keys()),
        })
        return policy
      }),
      admit: Effect.fn("JolliCourseTools.admit")(function* (event) {
        if (event.envelope.kind !== "primary" || !(yield* enabled) || admittedAccounts.has(event.envelope)) return
        const account = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
        if (account) admittedAccounts.set(event.envelope, account)
      }),
      context: Effect.fn("JolliCourseTools.context")(function* (event) {
        if (!(yield* enabled)) return
        const envelope = event.experimental?.envelope
        const account = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
        if (account && envelope) requestAccounts.set(envelope, account)
        const visible = event.tools[JolliSources.MEMBERS_TOOL]
        if (visible) {
          const definition = (yield* memberDefinition(event)) ?? JolliCourseToolRules.SUMMARY_MEMBER_DEFINITION
          visible.description = definition.description
          visible.input = structuredClone(definition.parameters)
        }
        Object.entries(event.tools).forEach(([name, tool]) => {
          if (!JolliCourseToolRules.COURSE_TOOL_IDS.has(name)) return
          const projected = JolliCourseToolRules.projectDefinition(name, tool.description, tool.input)
          tool.input = projected.input
        })
      }),
      retry: Effect.fn("JolliCourseTools.retry")(function* (event) {
        const envelope = event.experimental?.envelope
        if (
          !(yield* enabled) ||
          envelope?.kind !== "primary" ||
          envelope.session.id !== event.sessionID ||
          refusalCodeOf(event.error.response?.body) !== "assistant_closed"
        )
          return
        const account = requestAccounts.get(envelope)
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
        if (!event.tool.startsWith(JolliSources.COURSE_TOOL_PREFIX)) return
        const prepared = yield* prepare(event.tool, event.input, event, event.info?.input)
        // A program validates the public member schema first. The captured executor injects the binding afterwards.
        if (!event.codemode || event.tool !== JolliSources.MEMBERS_TOOL) event.input = prepared.args
        const binding = prepared.binding
        if (binding.type === "course" && JolliSources.isEvidenceTool(event.tool)) {
          const account = JolliCredentialLifecycle.key(prepared.identity)
          yield* citations.prefetch(
            JSON.stringify([account, binding.selection]),
            Effect.gen(function* () {
              yield* auth.assertCurrent(prepared.identity)
              if (JolliCredentialLifecycle.key(yield* auth.current()) !== account) return
              const included = (yield* guardrails.ofBinding(binding.selection))?.showCitations
              yield* auth.assertCurrent(prepared.identity)
              return JolliCredentialLifecycle.key(yield* auth.current()) === account ? included : undefined
            }).pipe(Effect.orElseSucceed(() => undefined)),
          )
        }
      }),
      after: Effect.fn("JolliCourseTools.after")(function* (event) {
        if (!event.tool.startsWith(JolliSources.COURSE_TOOL_PREFIX)) return
        if (
          !JolliCourseToolRules.COURSE_TOOL_IDS.has(event.tool) &&
          !JolliCourseToolRules.ACCOUNT_TOOL_IDS.has(event.tool) &&
          !JolliCourseToolPolicy.of(yield* SessionRequestContext.ToolOrigin)?.connectors.has(event.tool)
        )
          return
        if (event.status === "completed" && isRecord(event.input)) {
          pages.record(event.sessionID, event.tool, event.input, event.result)
        }
        if (event.status === "completed" && JolliSources.isEvidenceTool(event.tool)) {
          const binding = yield* JolliSessionBinding.read(store, event.sessionID)
          const account = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
          const included =
            binding.type === "course"
              ? yield* citations.read(JSON.stringify([JolliCredentialLifecycle.key(account), binding.selection]))
              : undefined
          const evidence =
            included === false ? undefined : JolliCourseToolEvidence.capture(event.tool, event.id, event.result)
          if (evidence)
            event.result = {
              ...event.result,
              metadata: {
                ...event.result.metadata,
                ...evidence,
              },
            }
        }
        yield* Effect.logInfo("jolli course tool", {
          "session.id": event.sessionID,
          tool: event.tool,
          failed: event.status === "error",
        })
      }),
      execute: Effect.fn("JolliCourseTools.execute")(function* (action, original, input, call, schema) {
        // Qualified Code Mode names can enter the captured executor without the canonical before hook.
        const prepared = yield* prepare(action, input, call, schema)
        const valid = authorize(action, call).pipe(
          Effect.map(
            (current) => JolliCredentialLifecycle.key(current) === JolliCredentialLifecycle.key(prepared.identity),
          ),
          Effect.orElseSucceed(() => false),
        )
        const envelope = yield* SessionRequestContext.ToolOrigin
        const step = JolliCourseToolPolicy.of(envelope)
        const directory = step?.connectors.has(action) ? step.key : undefined
        const result = yield* original(prepared.args, call).pipe(
          Effect.provideService(McpBuiltin.Invocation, {
            server: "jolliedu",
            action,
            sessionID: call.sessionID,
            directory,
            valid,
          }),
          // Permission.reply rechecks the pending execution outside the tool's request context.
          directory
            ? Effect.provideService(PermissionConstraints.Execution, {
                type: "course-connector",
                key: call.id,
                action,
                sessionID: call.sessionID,
                valid: valid.pipe(Effect.provideService(SessionRequestContext.ToolOrigin, envelope)),
              })
            : Effect.provideService(
                JolliCourseToolPolicy.Current,
                prepared.binding.type === "course" ? { action, sessionID: call.sessionID, valid } : undefined,
              ),
        )
        if (!(yield* valid)) return yield* refused()
        return result
      }),
    })
    return service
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
    yield* ctx.session.hook("experimental.request.admit", service.admit)
    yield* ctx.session.hook("retry", service.retry)
    yield* ctx.tool.hook("execute.before", service.before)
    yield* ctx.tool.hook("execute.after", service.after)
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.gen(function* () {
        const permit = yield* JolliCourseToolPolicy.Current
        // A connector permit opens the course outlet but leaves user approval to the native permission flow.
        if (
          event.effect === "ask" &&
          (JolliCourseToolRules.COURSE_TOOL_IDS.has(event.action) ||
            JolliCourseToolRules.ACCOUNT_TOOL_IDS.has(event.action)) &&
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
          .filter(
            (tool) =>
              JolliCourseToolRules.COURSE_TOOL_IDS.has(tool.id) || JolliCourseToolRules.ACCOUNT_TOOL_IDS.has(tool.id),
          )
          .forEach((entry) => {
            editor.update(entry.id, (tool) => {
              tool.description = JolliCourseToolRules.paginationDescription(entry.id, tool.description)
              const original = tool.execute
              const schema = tool.input
              tool.execute = (input, call) => service.execute(entry.id, original, input, call, schema)
            })
          })
      })
      .pipe(Effect.orDie)
  }),
})
