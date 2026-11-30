export * as StudentAdmissions from "./student-admissions"

import { and, eq, inArray, lte, max, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "@opencode-ai/core/database/database"
import { MessageTable, SessionEgressTable, StudentAdmissionTable } from "@opencode-ai/core/session/sql"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { MessageID, SessionID } from "./schema"

export function make(db: Database.Interface["db"]) {
  const record = Effect.fnUntraced(function* (sessionID: string, messageID: string, originID: string) {
    const id = SessionID.make(sessionID)
    const message = MessageID.make(messageID)
    yield* db
      .transaction(() =>
        Effect.gen(function* () {
          const [admission] = yield* db
            .insert(StudentAdmissionTable)
            .values({
              message_id: message,
              origin_id: MessageID.make(originID),
            })
            .returning({ seq: StudentAdmissionTable.seq })
            .all()
          yield* db
            .update(MessageTable)
            .set({ student_admission: admission.seq })
            .where(and(eq(MessageTable.id, message), eq(MessageTable.session_id, id)))
            .run()
          yield* db
            .insert(SessionEgressTable)
            .values({ session_id: id, first: admission.seq })
            .onConflictDoUpdate({
              target: SessionEgressTable.session_id,
              set: { first: sql`coalesce(${SessionEgressTable.first}, ${admission.seq})` },
            })
            .run()
        }),
      )
      .pipe(Effect.orDie)
  })

  const replay = Effect.fnUntraced(function* (source: SessionV1.User, replayID: string) {
    if (source.origin?.type !== "student") return
    // Copy only from a locally admitted projection whose original still exists. Reuse of the original ID
    // cannot validate an older copy, since deletion retired its sequence through the foreign key.
    const original = yield* db
      .select({ seq: StudentAdmissionTable.seq })
      .from(MessageTable)
      .innerJoin(StudentAdmissionTable, eq(StudentAdmissionTable.seq, MessageTable.student_admission))
      .where(
        and(
          eq(MessageTable.id, source.id),
          eq(MessageTable.session_id, source.sessionID),
          eq(StudentAdmissionTable.origin_id, source.origin.id),
        ),
      )
      .get()
      .pipe(Effect.orDie)
    if (original)
      yield* db
        .update(MessageTable)
        .set({ student_admission: original.seq })
        .where(and(eq(MessageTable.id, MessageID.make(replayID)), eq(MessageTable.session_id, source.sessionID)))
        .run()
        .pipe(Effect.orDie)
  })

  const seen = Effect.fnUntraced(function* (sessionID: string) {
    const row = yield* db
      .select({ seen: SessionEgressTable.seen })
      .from(SessionEgressTable)
      .where(eq(SessionEgressTable.session_id, SessionID.make(sessionID)))
      .get()
      .pipe(Effect.orDie)
    return row?.seen ?? 0
  })

  const visible = Effect.fnUntraced(function* (sessionID: string, messages: readonly SessionV1.WithParts[]) {
    const candidates = new Map(
      messages.flatMap(({ info }) =>
        info.role === "user" && info.sessionID === sessionID && info.origin?.type === "student"
          ? [[info.id, info.origin.id] as const]
          : [],
      ),
    )
    const previous = yield* seen(sessionID)
    // Bound SQLite parameters even for a long uncompressed conversation.
    const keys = [...candidates.keys()]
    const chunks = Array.from({ length: Math.ceil(keys.length / 500) }, (_, i) => keys.slice(i * 500, (i + 1) * 500))
    const maxima = yield* Effect.forEach(chunks, (ids) =>
      db
        .select({ id: MessageTable.id, origin: StudentAdmissionTable.origin_id, seq: StudentAdmissionTable.seq })
        .from(MessageTable)
        .innerJoin(StudentAdmissionTable, eq(StudentAdmissionTable.seq, MessageTable.student_admission))
        .where(and(eq(MessageTable.session_id, SessionID.make(sessionID)), inArray(MessageTable.id, ids)))
        .all()
        .pipe(
          Effect.orDie,
          Effect.map((rows) =>
            rows.reduce(
              (mark, row) => (candidates.get(row.id) === row.origin ? Math.max(mark, row.seq) : mark),
              previous,
            ),
          ),
        ),
    )
    return maxima.reduce((mark, value) => Math.max(mark, value), previous)
  })

  const markSeen = (sessionID: string, admission: number) =>
    db
      .update(SessionEgressTable)
      .set({ seen: sql`max(${SessionEgressTable.seen}, ${admission})` })
      .where(
        and(
          eq(SessionEgressTable.session_id, SessionID.make(sessionID)),
          lte(SessionEgressTable.first, admission),
          sql`${SessionEgressTable.seen} < ${admission}`,
        ),
      )
      .run()
      .pipe(Effect.orDie, Effect.asVoid)

  const closeOutlets = (sessionID: string, admission: number) =>
    db
      .insert(SessionEgressTable)
      .values({ session_id: SessionID.make(sessionID), closed: admission })
      .onConflictDoUpdate({
        target: SessionEgressTable.session_id,
        set: { closed: sql`max(${SessionEgressTable.closed}, ${admission})` },
      })
      .run()
      .pipe(Effect.orDie, Effect.asVoid)

  const anyClosed = Effect.fnUntraced(function* (views: readonly { id: string; visible: number }[]) {
    const admissions = new Map(views.map((view) => [SessionID.make(view.id), view.visible]))
    const rows = yield* db
      .select()
      .from(SessionEgressTable)
      .where(inArray(SessionEgressTable.session_id, [...admissions.keys()]))
      .all()
      .pipe(Effect.orDie)
    return rows.some((row) => admissions.get(row.session_id)! <= row.closed)
  })
  const outletsClosed = (sessionID: string, visible: number) => anyClosed([{ id: sessionID, visible }])

  const watermark = Effect.fnUntraced(function* () {
    const row = yield* db
      .get<{ seq: number }>(sql`select seq from sqlite_sequence where name = 'student_admission'`)
      .pipe(Effect.orDie)
    return row?.seq ?? 0
  })

  const latest = Effect.fnUntraced(function* (sessionID: string) {
    const row = yield* db
      .select({ seq: max(StudentAdmissionTable.seq) })
      .from(StudentAdmissionTable)
      .innerJoin(MessageTable, eq(MessageTable.id, StudentAdmissionTable.message_id))
      .where(eq(MessageTable.session_id, SessionID.make(sessionID)))
      .get()
      .pipe(Effect.orDie)
    return row?.seq ?? 0
  })

  return { record, replay, visible, seen, markSeen, closeOutlets, outletsClosed, anyClosed, watermark, latest }
}
