export * as JolliCourseTitle from "./course-title.js"

import { and, eq } from "drizzle-orm"
import { Cause, Context, DateTime, Effect, Layer, Option, Schema, Scope } from "effect"
import { HttpClient } from "effect/http"
import { isDeepStrictEqual } from "node:util"
import type { CourseBinding } from "@opencode/jolli/binding"
import type { Session } from "@opencode/schema/session"
import type { SessionRequestEnvelope } from "@opencode/plugin/effect/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { Hash } from "@opencode/util/hash"
import { isExactRootFallback } from "@opencode/util/session-title-fallback"
import { Database } from "../../database/database.js"
import { KeyedMutex } from "../../effect/keyed-mutex.js"
import { KV } from "../../kv.js"
import { SessionAdmissionTable, SessionMessageTable } from "../../session/sql.js"
import { SessionStore } from "../../session/store.js"
import { JolliAuth } from "./auth.js"
import { JolliCourseOwner } from "./course-owner.js"
import type { AccountIdentity } from "./gateway-auth.js"
import { JolliSessionBinding } from "./session-binding.js"
import { syncAcceptedTitle } from "./title.js"

export interface Admission {
  readonly session: SessionRequestEnvelope["session"]
  readonly identity: AccountIdentity
  readonly first: { readonly id: string; readonly text: string; readonly typedText?: string }
  readonly valid: Effect.Effect<boolean>
  readonly sync: (title: string) => Effect.Effect<void>
}

/** The local title fiber inherits the exact admission that started it. */
export const Current = Context.Reference<Admission | undefined>("@opencode/JolliCourseTitle/Current", {
  defaultValue: () => undefined,
})

/** Only the native runner can schedule title work from a successful primary response. */
export const OnAccepted = Context.Reference<((admission: Admission) => Effect.Effect<void>) | undefined>(
  "@opencode/JolliCourseTitle/OnAccepted",
  { defaultValue: () => undefined },
)

interface Target {
  readonly session: Pick<Session.Info, "id" | "location">
  readonly title: string
  readonly identity: AccountIdentity
  readonly enabled: Effect.Effect<boolean>
}

interface Interface {
  /** Captures the local incarnation before sending a primary request and records it only upon acceptance. */
  readonly confirmation: (
    id: Session.ID,
    identity: AccountIdentity,
    binding: CourseBinding,
    sequence: number,
  ) => Effect.Effect<Effect.Effect<void>>
  readonly sync: (target: Target) => Effect.Effect<void>
  /** Called only after a native rename has committed. */
  readonly renamed: (session: Session.Info, title: string, enabled: Effect.Effect<boolean>) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/JolliCourseTitle") {}

const decodeConfirmation = Schema.decodeUnknownOption(
  Schema.Struct({
    target: Schema.String,
    sequence: Schema.Int,
  }),
)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const kv = yield* KV.Service
    const store = yield* SessionStore.Service
    const owners = yield* JolliCourseOwner.Service
    const auth = yield* JolliAuth.Service
    const outbound = yield* HttpClient.HttpClient
    const scope = yield* Scope.Scope
    const locks = yield* KeyedMutex.make<Session.ID>()
    const synced = new Map<Session.ID, { receipt: string; title: string }>()

    const key = (id: Session.ID) => `jolli:course-title-admission:${id}`
    const receipt = (identity: AccountIdentity, binding: CourseBinding) =>
      Hash.sha256(JSON.stringify([JolliCourseOwner.fingerprint(identity), binding.courseId, binding.assistantId]))
    const readConfirmation = (id: Session.ID) =>
      kv.get(key(id)).pipe(Effect.map((value) => Option.getOrUndefined(decodeConfirmation(value))))
    const hasInput = (id: Session.ID, sequence: number) =>
      db
        .select({ id: SessionMessageTable.id })
        .from(SessionMessageTable)
        .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
        .where(
          and(
            eq(SessionMessageTable.session_id, id),
            eq(SessionMessageTable.type, "user"),
            eq(SessionAdmissionTable.sequence, sequence),
            eq(SessionAdmissionTable.origin, "interactive"),
          ),
        )
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined),
        )

    const sync = Effect.fn("JolliCourseTitle.sync")(function* (target: Target) {
      const id = target.session.id
      if (target.title.length === 0) return
      const binding = yield* JolliSessionBinding.read(store, id)
      if (binding.type !== "course") return
      const expected = receipt(target.identity, binding.selection)
      const confirmed = yield* readConfirmation(id)
      if (confirmed?.target !== expected) return

      const valid = Effect.gen(function* () {
        const session = yield* store.get(id)
        if (
          !session ||
          session.parentID ||
          session.title !== target.title ||
          isExactRootFallback({
            title: session.title,
            time: { created: DateTime.toEpochMillis(session.time.created) },
          }) ||
          !isDeepStrictEqual(session.location, target.session.location) ||
          !(yield* hasInput(id, confirmed.sequence))
        )
          return false
        const latest = yield* JolliSessionBinding.read(store, id)
        return (
          latest.type === "course" &&
          isDeepStrictEqual(latest.selection, binding.selection) &&
          (yield* owners.allows(id, target.identity)) &&
          (yield* target.enabled)
        )
      })
      yield* locks.withLock(id)(
        Effect.gen(function* () {
          const previous = synced.get(id)
          if (previous?.receipt === expected && previous.title === target.title) return
          if (!(yield* valid)) return
          // If a write times out, its outcome is uncertain and the previous name is no longer confirmed.
          synced.delete(id)
          const completed = yield* syncAcceptedTitle({
            auth,
            identity: target.identity,
            sessionID: id,
            scope: binding.target.org,
            title: target.title,
            valid,
          }).pipe(Effect.provideService(HttpClient.HttpClient, outbound))
          if (!completed) return
          synced.set(id, { receipt: expected, title: target.title })
          if (synced.size > 512) {
            const oldest = synced.keys().next().value
            if (oldest !== undefined) synced.delete(oldest)
          }
        }),
      )
    })

    return Service.of({
      confirmation: Effect.fn("JolliCourseTitle.confirmation")(function* (id, identity, binding, sequence) {
        const expected = receipt(identity, binding)
        const existing = yield* readConfirmation(id)
        if (existing?.target === expected && (yield* hasInput(id, existing.sequence))) return Effect.void
        return db
          .transaction(() =>
            Effect.gen(function* () {
              if (!(yield* hasInput(id, sequence))) return
              yield* kv.set(key(id), { target: expected, sequence })
            }),
          )
          .pipe(
            Effect.orDie,
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              () => Effect.logWarning("Could not record Jolli course title admission", { sessionID: id }),
            ),
          )
      }),
      sync,
      renamed: Effect.fn("JolliCourseTitle.renamed")(
        function* (session, title, enabled) {
          if (!(yield* kv.get(key(session.id)))) return
          const identity = yield* auth.current().pipe(Effect.orElseSucceed(() => undefined))
          if (!identity) return
          yield* Effect.forkIn(sync({ session, title, identity, enabled }), scope)
        },
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.logWarning("Could not schedule Jolli course title sync"),
        ),
      ),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, KV.node, SessionStore.node, JolliCourseOwner.node, JolliAuth.node, httpClient],
})
