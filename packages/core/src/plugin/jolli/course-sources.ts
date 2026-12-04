export * as JolliCourseSources from "./course-sources.js"

import { LLMClient, LLMEvent, Message, SystemPart, type LLMRequest } from "@opencode/ai/effect"
import { JolliSources } from "@opencode/jolli/sources"
import { define } from "@opencode/plugin/effect/plugin"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import type { Agent } from "@opencode/schema/agent"
import { Rpc } from "@opencode/schema/rpc"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Hash } from "@opencode/util/hash"
import { Cause, Context, Effect, FiberMap, Layer, Option, Schema, Scope, Stream } from "effect"
import { Database } from "../../database/database.js"
import { llmClient } from "../../effect/app-node-platform.js"
import { Flag } from "../../flag.js"
import { KV } from "../../kv.js"
import { Location } from "../../location.js"
import { SessionAdmission } from "../../session/admission.js"
import { SessionHistory } from "../../session/history.js"
import { SessionModelRequest } from "../../session/model-request.js"
import type { SessionRunnerModel } from "../../session/runner/model.js"
import { SessionStore } from "../../session/store.js"
import { JolliAuth } from "./auth.js"
import { JolliCourseOwner } from "./course-owner.js"
import { childSources } from "./course-child-sources.js"
import { JolliCourseRequest } from "./course-request.js"
import { JolliCourseSourceEvidence } from "./course-source-evidence.js"
import type { AccountIdentity } from "./gateway-auth.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliSourceRequest } from "./source-request.js"

const sourceList = Schema.Array(JolliSources.AnswerSource)
const resultCodec = Schema.toCodecJson(Schema.Struct({ version: Schema.Literal(1), sources: sourceList }))
const decodeStored = Schema.decodeUnknownOption(resultCodec)
const encodeStored = Schema.encodeSync(resultCodec)

export const Definition = Rpc.define({
  id: "jolli.course-sources",
  methods: {
    get: {
      input: Schema.Struct({
        sessionID: Session.ID,
        messageID: SessionMessage.ID,
        part: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
      output: sourceList,
    },
  },
  events: {},
})

type Lookup = Schema.Schema.Type<typeof Definition.methods.get.input>

interface Interface {
  readonly completed: (input: {
    readonly envelope?: SessionRequestEnvelope
    readonly model: SessionRunnerModel.Resolved
    readonly agent: Agent.ID
    readonly request: LLMRequest
    readonly history: ReadonlyArray<SessionMessage.Info>
  }) => Effect.Effect<void>
  readonly get: (input: Lookup) => Effect.Effect<ReadonlyArray<JolliSources.AnswerSource>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseSources") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const flags = yield* Flag.Service
    const kv = yield* KV.Service
    const store = yield* SessionStore.Service
    const auth = yield* JolliAuth.Service
    const owners = yield* JolliCourseOwner.Service
    const location = yield* Location.Service
    const llm = yield* LLMClient.Service
    const requests = yield* SessionModelRequest.Service
    const jobs = yield* FiberMap.make<string, void, never>()
    const attempted = new Set<string>()
    const here = (session: Pick<Session.Info, "location">) =>
      session.location.directory === location.directory && session.location.workspaceID === location.workspaceID
    const enabled = () =>
      flags
        .enabled("jolli_login")
        .pipe(Effect.flatMap((enabled) => (enabled ? flags.enabled("jolli_session") : Effect.succeed(false))))
    const key = (input: Lookup, account: AccountIdentity, text: string) =>
      `jolli:course-sources:${Hash.sha256(
        JSON.stringify([JolliCourseOwner.fingerprint(account), input.sessionID, input.messageID, input.part, text]),
      )}`
    const readAnswer = Effect.fnUntraced(function* (input: Lookup) {
      const stored = yield* store.messageWithRefs(input.messageID)
      if (stored?.sessionID !== input.sessionID || stored.message.type !== "assistant" || stored.message.error) return
      const part = stored.message.content[input.part]
      if (part?.type === "text") return part.text
    })

    return Service.of({
      completed: Effect.fn("JolliCourseSources.completed")(function* (input) {
        const envelope = input.envelope
        if (!envelope?.assistantMessageID || !here(envelope.session)) return
        const accepted = JolliCourseRequest.acceptedForSources(envelope)
        if (!accepted) return
        const stored = yield* store.messageWithRefs(envelope.assistantMessageID)
        if (stored?.sessionID !== envelope.session.id || stored.message.type !== "assistant") return
        const compacted = accepted.turn.checkpointID
          ? yield* JolliCourseSourceEvidence.beforeCheckpoint(
              db,
              envelope.session.id,
              accepted.turn.messageID,
              accepted.turn.sequence,
              accepted.turn.checkpointID,
              accepted.turn.overflowAfter,
            ).pipe(Effect.orElseSucceed(() => []))
          : undefined
        const answer = JolliCourseSourceEvidence.collect({
          turnID: accepted.turn.messageID,
          checkpointID: accepted.turn.checkpointID,
          history: input.history,
          request: input.request,
          final: stored.message,
          compacted,
        })
        if (!answer || !(yield* enabled())) return
        const session = yield* store.get(envelope.session.id)
        if (!session || session.parentID || !here(session)) return
        const binding = yield* JolliSessionBinding.read(store, session.id)
        if (binding.type !== "course") return
        const target = { sessionID: session.id, messageID: answer.messageID, part: answer.part }
        const resultKey = key(target, accepted.identity, answer.text)
        if (attempted.has(resultKey) || (yield* FiberMap.has(jobs, resultKey))) return
        const current = Effect.gen(function* () {
          const active = yield* auth.current()
          if (
            !active ||
            active.generation !== accepted.identity.generation ||
            JolliCourseOwner.fingerprint(active) !== JolliCourseOwner.fingerprint(accepted.identity)
          )
            return false
          const latest = yield* store.get(session.id)
          if (!latest || !here(latest) || latest.parentID) return false
          const user = yield* store.messageWithRefs(accepted.turn.messageID)
          if (
            user?.sessionID !== session.id ||
            user.message.type !== "user" ||
            user.message.text !== accepted.turn.text
          )
            return false
          const admission = yield* SessionAdmission.interactiveMessage(db, session.id, accepted.turn.messageID)
          if (admission?.sequence !== accepted.turn.sequence) return false
          if (
            accepted.turn.checkpointID &&
            !(yield* SessionHistory.completedCheckpointSeq(db, session.id, accepted.turn.checkpointID))
          )
            return false
          const selected = yield* JolliSessionBinding.read(store, session.id)
          return (
            selected.type === "course" &&
            selected.selection.courseId === binding.selection.courseId &&
            selected.selection.assistantId === binding.selection.assistantId &&
            (yield* owners.allows(session.id, accepted.identity)) &&
            (yield* readAnswer(target)) === answer.text
          )
        })
        const model = input.model
        const agent = input.agent
        const select = Effect.gen(function* () {
          if (!(yield* current) || (yield* kv.get(resultKey)) !== undefined) return
          const delegated = yield* childSources(
            { db, store, course: binding.selection, account: accepted.identity },
            session.id,
            answer.calls,
          ).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              () => Effect.succeed([]),
            ),
            Effect.orDie,
          )
          const candidates = JolliSources.turnCandidates([...answer.evidence, ...delegated])
          if (candidates.length === 0) return
          const selected = yield* JolliSources.select({
            answer: answer.answer,
            candidates,
            complete: (messages) =>
              Effect.gen(function* () {
                const prepared = yield* requests.generate({
                  session,
                  model,
                  agent,
                  system: [SystemPart.make(JolliSources.SELECTION_SYSTEM_PROMPT)],
                  messages: messages.map((item) =>
                    item.role === "user" ? Message.user(item.content) : Message.assistant(item.content),
                  ),
                })
                const overflow = JolliSources.selectionMeter()
                let text = ""
                let oversized = false
                let finishReason: string | undefined
                yield* llm.stream(prepared.request, prepared.options).pipe(
                  Stream.takeUntil((event) => {
                    if (LLMEvent.is.textDelta(event)) {
                      text += event.text
                      oversized = overflow(text)
                    }
                    if (LLMEvent.is.finish(event)) finishReason = event.reason.normalized
                    return oversized
                  }),
                  Stream.runDrain,
                )
                return { text, oversized, finishReason }
              }).pipe(
                Effect.provideService(JolliSourceRequest.Current, {
                  sessionID: session.id,
                  identity: accepted.identity,
                  valid: current,
                }),
              ),
          })
          yield* db.transaction(() =>
            Effect.gen(function* () {
              if (yield* current) yield* kv.set(resultKey, encodeStored({ version: 1, sources: selected.sources }))
            }),
          )
        }).pipe(
          Effect.timeout("25 seconds"),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.logDebug("Jolli course source selection ended without a result", { sessionID: session.id }),
          ),
          Effect.orDie,
          Effect.ensuring(
            Effect.sync(() => {
              attempted.add(resultKey)
              if (attempted.size <= 1024) return
              const oldest = attempted.values().next().value
              if (oldest !== undefined) attempted.delete(oldest)
            }),
          ),
        )
        yield* FiberMap.run(jobs, resultKey, select, { onlyIfMissing: true })
      }),
      get: Effect.fn("JolliCourseSources.get")(function* (input) {
        if (!(yield* enabled())) return []
        const session = yield* store.get(input.sessionID)
        if (!session || !here(session)) return []
        if ((yield* JolliSessionBinding.read(store, session.id)).type !== "course") return []
        const account = yield* auth.current()
        if (!account || !(yield* owners.allows(session.id, account))) return []
        const text = yield* readAnswer(input)
        if (!text) return []
        const result = decodeStored(yield* kv.get(key(input, account, text)))
        return Option.getOrUndefined(result)?.sources ?? []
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
    KV.node,
    SessionStore.node,
    JolliAuth.node,
    JolliCourseOwner.node,
    Location.node,
    llmClient,
    SessionModelRequest.node,
  ],
})

export const Plugin = define<Service | Scope.Scope>({
  id: "jolli.course-sources",
  effect: Effect.fn(function* (ctx) {
    const sources = yield* Service
    yield* ctx.rpc.register(Definition, { get: sources.get }).pipe(Effect.orDie)
  }),
})
