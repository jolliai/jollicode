export * as JolliCourseSkillFork from "./course-skill-fork.js"

import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { Effect, Option, Schema, Semaphore } from "effect"
import { Jolli } from "@opencode/schema/jolli"
import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import type { Database } from "../../database/database.js"
import { KVTable } from "../../kv/sql.js"
import { SessionHistory } from "../../session/history.js"
import { SessionMessageTable } from "../../session/sql.js"
import type { SessionStore } from "../../session/store.js"
import { JolliCourseSkillHistory } from "./course-skill-history.js"
import { JolliSessionBinding } from "./session-binding.js"
import { JolliCourseRequestError } from "./transport.js"

const unavailable = () => new JolliCourseRequestError("The course skills of this fork have not been synced yet.", true)
const copiesSchema = Schema.Array(Schema.Tuple([Schema.Number, Jolli.CourseSkillReference]))
const decodeCopies = Schema.decodeUnknownOption(copiesSchema)
const encodeCopies = Schema.encodeSync(Schema.toCodecJson(copiesSchema))

export const make = (db: Database.Interface["db"], store: Pick<SessionStore.Interface, "get">) => {
  // The Session runner serializes steps; background compaction can prepare the same history concurrently.
  const copying = Semaphore.makeUnsafe(1)
  return Effect.fn("JolliCourseSkillFork.restore")(function* (input: {
    readonly session: Session.Info
    readonly messages: ReadonlyArray<SessionMessage.Info>
    readonly binding: Extract<Effect.Success<ReturnType<typeof JolliSessionBinding.read>>, { type: "course" }>
    readonly copy: (
      source: Session.ID,
      destination: Session.ID,
      references: ReadonlyArray<Jolli.CourseSkillReference>,
    ) => Effect.Effect<ReadonlyArray<{ sourceMessageId: number; reference: Jolli.CourseSkillReference }>, Error>
  }) {
    if (!input.session.fork) return
    const lineage = new Set<Session.ID>()
    const resolve = Effect.fnUntraced(function* (
      session: Session.Info,
    ): Effect.fn.Return<
      { prefix: string; copies: ReadonlyMap<number, Jolli.CourseSkillReference> } | undefined,
      JolliCourseRequestError
    > {
      if (!session.fork) return
      if (lineage.has(session.id)) return yield* Effect.fail(unavailable())
      lineage.add(session.id)
      const prefix = yield* SessionHistory.forkMessagePrefix(db, session.id)
      if (!prefix) return yield* Effect.fail(unavailable())
      const key = `jolli:course-skill-fork:${session.id}:${prefix}`
      const get = db.select({ value: KVTable.value }).from(KVTable).where(eq(KVTable.key, key)).get().pipe(Effect.orDie)
      const stored = yield* get
      if (stored) {
        const copies = decodeCopies(stored.value)
        if (Option.isNone(copies)) return yield* Effect.fail(unavailable())
        return { prefix, copies: new Map(copies.value) }
      }
      const copied = yield* db
        .transaction(() =>
          Effect.gen(function* () {
            const rows = yield* db
              .select()
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, session.id),
                  inArray(SessionMessageTable.type, ["assistant", "compaction"]),
                  sql`substr(${SessionMessageTable.id}, 1, ${prefix.length}) = ${prefix}`,
                ),
              )
              .orderBy(asc(SessionMessageTable.seq))
              .all()
              .pipe(Effect.orDie)
            return yield* SessionHistory.decodeMessageRowsWithRefs(db, rows)
          }),
        )
        .pipe(Effect.mapError(() => unavailable()))
      const references = JolliCourseSkillHistory.references(copied)
      if (references.length === 0) return { prefix, copies: new Map() }
      const source = yield* store.get(session.fork.sessionID)
      if (!source) return yield* Effect.fail(unavailable())
      const binding = yield* JolliSessionBinding.read(store, source.id)
      if (
        binding.type !== "course" ||
        binding.selection.courseId !== input.binding.selection.courseId ||
        binding.selection.assistantId !== input.binding.selection.assistantId
      )
        return yield* Effect.fail(unavailable())
      const inherited = yield* resolve(source)
      const originals = new Map(references.map((ref) => [ref.messageId, inherited?.copies.get(ref.messageId) ?? ref]))
      const effective = new Map(Array.from(originals.values(), (ref) => [ref.messageId, ref]))
      const result = yield* input
        .copy(source.id, session.id, [...effective.values()])
        .pipe(Effect.mapError(() => unavailable()))
      const remapped = new Map(result.map((copy) => [copy.sourceMessageId, copy.reference]))
      const entries: Array<readonly [number, Jolli.CourseSkillReference]> = []
      for (const [id, ref] of originals) {
        const copy = remapped.get(ref.messageId)
        if (!copy || originals.has(copy.messageId)) return yield* Effect.fail(unavailable())
        entries.push([id, copy])
      }
      // Only the complete set becomes visible. If another process wrote it first, use the committed set.
      yield* db
        .insert(KVTable)
        .values({ key, value: encodeCopies(entries) })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const saved = decodeCopies((yield* get)?.value)
      if (Option.isNone(saved)) return yield* Effect.fail(unavailable())
      return { prefix, copies: new Map(saved.value) }
    })
    const mapped = yield* copying.withPermit(resolve(input.session)).pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError(() => unavailable()),
    )
    if (!mapped) return
    const inherited = input.messages.filter((message) => message.id.startsWith(mapped.prefix))
    if (
      JolliCourseSkillHistory.references(inherited).some((ref) => !mapped.copies.has(ref.messageId)) ||
      (mapped.copies.size > 0 && inherited.some(SessionHistory.isNativeCompaction))
    )
      return yield* Effect.fail(unavailable())
    return {
      messages: JolliCourseSkillHistory.restore(input.messages, mapped.copies, mapped.prefix),
      sourceIDs: [...mapped.copies.keys()],
    }
  })
}
