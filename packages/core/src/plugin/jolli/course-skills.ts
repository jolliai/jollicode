export * as JolliCourseSkills from "./course-skills.js"

import { ToolFailure } from "@opencode/ai/effect"
import { define } from "@opencode/plugin/effect/plugin"
import { CourseSkillName } from "@opencode/schema/course-skill-name"
import type { Model } from "@opencode/schema/model"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Tool } from "@opencode/schema/tool"
import { isJolliProviderId } from "@opencode/jolli/gateway-config"
import type { JolliApiError } from "@opencode/jolli/gateway-wire"
import { CourseSkillHistory } from "@opencode/jolli/skill-history"
import { JolliSignedOut, JolliUnavailable } from "@opencode/jolli/credential-error"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Context, Effect, Layer, Scope } from "effect"
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http"
import { Database } from "../../database/database.js"
import { Flag } from "../../flag.js"
import { Permission } from "../../permission.js"
import { InstructionEntry } from "../../session/instruction-entry.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionRequestContext } from "../../session/request-context.js"
import { SessionStore } from "../../session/store.js"
import { SkillTool } from "../../tool/plugin/skill.js"
import { JolliAuth } from "./auth.js"
import { JolliCourseOwner } from "./course-owner.js"
import { JolliCourseRequest } from "./course-request.js"
import { JolliCourseSkillFork } from "./course-skill-fork.js"
import type { AccountIdentity, GatewayAuth } from "./gateway-auth.js"
import { JolliHost } from "./host.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliSkills } from "./skills.js"
import { JolliCourseRequestError } from "./transport.js"

const instructionKey = InstructionEntry.Key.make("jolli-course-skills")
const Account = Context.Reference<AccountIdentity | undefined>("@opencode/JolliCourseSkills/Account", {
  defaultValue: () => undefined,
})

const unavailable = () => new Tool.Error({ message: "Could not load this skill in the current course session." })

export const replayForkTranscript = (session: Session.Info, model: Model.Ref) =>
  session.fork !== undefined && isJolliProviderId(model.providerID) && JolliSessionBinding.marked(session.metadata)

export interface Interface {
  readonly restore: (
    session: Session.Info,
    model: Model.Ref,
    history: ReadonlyArray<SessionMessage.Info>,
  ) => Effect.Effect<
    { readonly messages: ReadonlyArray<SessionMessage.Info>; readonly sourceIDs: ReadonlyArray<number> } | undefined,
    JolliCourseRequestError
  >
  readonly refresh: (sessionID: Session.ID, model?: Model.Ref, policy?: Permission.Policy.Policy) => Effect.Effect<void>
  readonly bootstrap: (session: Session.Info, model: Model.Ref) => Effect.Effect<boolean>
  readonly handles: (sessionID: Session.ID) => Effect.Effect<boolean>
  readonly execute: (
    name: string,
    call: Tool.Context,
    authorize: Effect.Effect<void, Tool.Error>,
  ) => Effect.Effect<Tool.Result<typeof SkillTool.Output>, Tool.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseSkills") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const flags = yield* Flag.Service
    const database = yield* Database.Service
    const auth = yield* JolliAuth.Service
    const owners = yield* JolliCourseOwner.Service
    const host = yield* JolliHost.Service
    const entries = yield* InstructionEntry.Service
    const store = yield* SessionStore.Service
    const outbound = yield* HttpClient.HttpClient

    const active = Effect.fn("JolliCourseSkills.active")(function* () {
      const expected = yield* Account
      if (!expected) return yield* new JolliSignedOut({ message: "Course skill has no account" })
      yield* auth
        .assertCurrent(expected)
        .pipe(Effect.mapError(() => new JolliSignedOut({ message: "The course skill's account changed" })))
      return expected
    })
    const request = (local: boolean) =>
      Effect.gen(function* () {
        const expected = yield* active()
        const result = yield* (local ? auth.localRequest() : auth.request()).pipe(
          Effect.mapError(
            () => new JolliUnavailable({ message: "Course skill authentication is temporarily unavailable" }),
          ),
        )
        yield* active()
        if (
          !result ||
          result.identity.cacheIdentity !== expected.cacheIdentity ||
          result.identity.generation !== expected.generation
        )
          return undefined
        return { ...result.request, identity: JSON.stringify([expected.cacheIdentity, expected.generation]) }
      })
    const scopedAuth: GatewayAuth = {
      localRequest: () => request(true),
      request: () => request(false),
      refused: (token) =>
        Effect.gen(function* () {
          const expected = yield* active()
          const refreshed = yield* auth
            .refused({ identity: expected, token })
            .pipe(Effect.mapError(() => new JolliUnavailable({ message: "Could not renew course skill credentials" })))
          if (!refreshed) return yield* new JolliSignedOut({ message: "Could not renew course skill credentials" })
          return refreshed
        }),
    }
    const gatedHttp = HttpClient.make((request) =>
      active().pipe(
        Effect.mapError(
          () =>
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "Course skill account changed" }),
            }),
        ),
        Effect.andThen(
          outbound.execute(request).pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })),
        ),
      ),
    )
    const skills = yield* JolliSkills.make(scopedAuth, Layer.succeed(HttpClient.HttpClient, gatedHttp))
    const restoreFork = JolliCourseSkillFork.make(database.db, store)
    const enabled = () =>
      Effect.gen(function* () {
        return (yield* flags.enabled("jolli_login")) && (yield* flags.enabled("jolli_session"))
      })

    const list = Effect.fn("JolliCourseSkills.list")(function* (sessionID: Session.ID, model?: Model.Ref) {
      if (!model || !isJolliProviderId(model.providerID)) return
      const binding = yield* JolliSessionBinding.read(store, sessionID)
      if (binding.type !== "course") return
      const identity = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
      if (!identity || !(yield* owners.allows(sessionID, identity))) return
      yield* JolliCourseRequest.grant(binding, model, { host, identity })
      const available = yield* skills
        .list({ id: sessionID, metadata: { jolli: binding.selection } })
        .pipe(Effect.provideService(Account, identity))
      yield* auth.assertCurrent(identity)
      return available
    })

    return Service.of({
      bootstrap: Effect.fn("JolliCourseSkills.bootstrap")(function* (session, model) {
        if (session.parentID || session.fork || !isJolliProviderId(model.providerID) || !(yield* enabled()))
          return false
        const binding = yield* JolliSessionBinding.read(store, session.id)
        if (binding.type !== "course") return false
        const admission = yield* SessionAdmission.latestInteractive(database.db, session.id)
        if (!admission) return false
        const prompt = yield* store.messageWithRefs(admission.messageID)
        if (prompt?.sessionID !== session.id || prompt.message.type !== "user" || !prompt.message.text.trim())
          return false
        const identity = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
        if (!identity || (yield* owners.allows(session.id, identity))) return false
        return yield* JolliCourseRequest.grant(binding, model, { host, identity }).pipe(
          Effect.andThen(auth.assertCurrent(identity)),
          Effect.andThen(owners.allows(session.id, identity, true)),
          Effect.orElseSucceed(() => false),
        )
      }),
      restore: Effect.fn("JolliCourseSkills.restore")(function* (session, model, messages) {
        if (!session.fork || !isJolliProviderId(model.providerID) || !(yield* enabled())) return
        const binding = yield* JolliSessionBinding.read(store, session.id)
        if (binding.type !== "course") return
        const identity = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
        const unavailable = () =>
          new JolliCourseRequestError("This fork is not allowed to sync its course skills.", true)
        if (!identity || !(yield* owners.allows(session.id, identity))) return yield* Effect.fail(unavailable())
        yield* JolliCourseRequest.grant(binding, model, { host, identity })
        const admissions = yield* SessionAdmission.snapshot(session.id).pipe(
          Effect.provideService(Database.Service, database),
        )
        const interactive = new Set(
          admissions.filter((item) => item.origin === "interactive").map((item) => item.messageID),
        )
        if (!messages.some((message) => message.type === "user" && interactive.has(message.id)))
          return yield* Effect.fail(unavailable())
        return yield* restoreFork({
          session,
          binding,
          messages,
          copy: (source, destination, references) =>
            skills
              .fork({
                source: { id: source, metadata: { jolli: binding.selection } },
                sessionID: destination,
                references,
              })
              .pipe(
                Effect.provideService(Account, identity),
                Effect.tap(() => auth.assertCurrent(identity).pipe(Effect.mapError(() => unavailable()))),
              ),
        })
      }),
      handles: (sessionID) =>
        Effect.gen(function* () {
          return (yield* enabled()) && (yield* JolliSessionBinding.read(store, sessionID)).type === "course"
        }),
      refresh: Effect.fn("JolliCourseSkills.refresh")(function* (sessionID, model, policy) {
        if (!(yield* enabled())) return
        const available = yield* list(sessionID, model).pipe(Effect.orElseSucceed(() => undefined))
        if (!available?.length) return yield* entries.remove({ sessionID, key: instructionKey })
        const names = Array.from(Map.groupBy(available, (skill) => skill.toolName).values())
          .filter(
            (group) =>
              group.length === 1 &&
              group[0].toolName.length <= 160 &&
              (!policy || Permission.Policy.evaluateAll(policy, SkillTool.name, [group[0].toolName]) !== "deny"),
          )
          .map(([skill]) => ({ id: skill.toolName, description: skill.description.slice(0, 800) }))
          .sort((left, right) => left.id.localeCompare(right.id))
          .slice(0, 100)
        const value = `Use the skill tool with an exact ID to load a course skill.\n${JSON.stringify(names)}`
        yield* entries
          .put({ sessionID, key: instructionKey, value })
          .pipe(
            Effect.catchTag("InstructionEntryValueTooLargeError", () =>
              entries.remove({ sessionID, key: instructionKey }),
            ),
          )
      }),
      execute: Effect.fn("JolliCourseSkills.execute")(function* (name, call, authorize) {
        if (!(yield* enabled()) || !call.id || call.codemode || call.automation) return yield* unavailable()
        const envelope = yield* SessionRequestContext.ToolOrigin
        if (!envelope || envelope.session.id !== call.sessionID || envelope.assistantMessageID !== call.messageID)
          return yield* unavailable()
        const identity = JolliCourseRequest.accepted(envelope)
        if (!identity || !(yield* owners.allows(call.sessionID, identity))) return yield* unavailable()
        const binding = yield* JolliSessionBinding.read(store, call.sessionID)
        if (binding.type !== "course") return yield* unavailable()
        const session = { id: call.sessionID, metadata: { jolli: binding.selection } }
        const response = yield* store.messageWithRefs(call.messageID)
        if (
          response?.sessionID !== call.sessionID ||
          response.message.type !== "assistant" ||
          !response.message.content.some(
            (part) => part.type === "tool" && part.id === call.id && part.name === SkillTool.name,
          )
        )
          return yield* unavailable()
        // The student sees one sentence for every refusal; the log keeps which request failed and why.
        const refused = (step: string) => (error: JolliApiError) =>
          Effect.logWarning("Jolli: course skill unavailable", {
            sessionID: call.sessionID,
            skill: name,
            step,
            path: error.path,
            status: error.status,
            code: error.code,
            message: error.message,
          })
        const selected = yield* skills.select(session, name).pipe(
          Effect.provideService(Account, identity),
          Effect.tapError(refused("catalog")),
          Effect.mapError(() => unavailable()),
        )
        yield* authorize
        if (!(yield* enabled()) || !(yield* owners.allows(call.sessionID, identity))) return yield* unavailable()
        const turn = envelope.sources.findLast((source) => source.role === "user" && source.origin === "interactive")
        const reference = yield* skills.invoke(session, selected, call.id, turn?.messageID).pipe(
          Effect.provideService(Account, identity),
          Effect.tapError(refused("invocation")),
          Effect.mapError(() => unavailable()),
        )
        yield* auth.assertCurrent(identity).pipe(Effect.mapError(() => unavailable()))
        // The gateway may name the call itself (Gemini); it then says which of the client's calls it means.
        if (CourseSkillHistory.callID(reference) !== call.id) {
          yield* Effect.logWarning("Jolli: course skill reference names another tool call", {
            sessionID: call.sessionID,
            skill: name,
            toolCallId: call.id,
            referenced: reference.toolCallId,
            clientToolCallId: reference.clientToolCallId,
          })
          return yield* unavailable()
        }
        const content = JSON.stringify(reference)
        return {
          output: { directory: "", content },
          content,
          metadata: { name, source: "course" },
        }
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    Flag.node,
    JolliAuth.node,
    JolliCourseOwner.node,
    JolliHost.node,
    InstructionEntry.node,
    SessionStore.node,
    httpClient,
  ],
})

export const Plugin = define<Service | Permission.Service | Scope.Scope>({
  id: "jolli.tool.course-skill",
  effect: Effect.fn("JolliCourseSkills.Plugin")(function* (ctx) {
    const skills = yield* Service
    const permission = yield* Permission.Service
    yield* ctx.tool
      .transform((editor) =>
        editor.update(SkillTool.name, (tool) => {
          const original = tool.execute
          tool.execute = (input, call) => {
            if (typeof input?.id !== "string" || !CourseSkillName.isCourse(input.id)) return original(input, call)
            return skills.handles(call.sessionID).pipe(
              Effect.flatMap((handles) =>
                handles
                  ? skills.execute(
                      input.id,
                      call,
                      permission
                        .assert({
                          action: SkillTool.name,
                          resources: [input.id],
                          save: [input.id],
                          ...Permission.invocation(call),
                        })
                        .pipe(
                          Effect.mapError((error) =>
                            error instanceof Permission.CorrectedError || error instanceof Permission.BlockedError
                              ? new ToolFailure({ message: error.message, error })
                              : unavailable(),
                          ),
                        ),
                    )
                  : original(input, call),
              ),
            )
          }
        }),
      )
      .pipe(Effect.orDie)
  }),
})
