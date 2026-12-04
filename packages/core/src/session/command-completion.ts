export * as SessionCommandCompletion from "./command-completion.js"

import type { Session } from "@opencode/schema/session"
import type { SessionMessage } from "@opencode/schema/session-message"
import { and, desc, eq, exists, isNull, lt, sql } from "drizzle-orm"
import { Context, Data, Effect } from "effect"
import type { Bus } from "../bus.js"
import type { Database } from "../database/database.js"
import { SessionEvent } from "./event.js"
import { SessionCommandTable, SessionMessageTable } from "./sql.js"

interface Invocation {
  readonly sessionID: Session.ID
  readonly messageID: SessionMessage.ID
  readonly name: string
}

export const Current = Context.Reference<Invocation | undefined>("@opencode/SessionCommandCompletion", {
  defaultValue: () => undefined,
})

/** Record intent before expansion, which can call external systems. A crash before admission leaves it uncertain. */
export const reserve = (db: Database.Interface["db"], input: Invocation) =>
  db
    .insert(SessionCommandTable)
    .values({ message_id: input.messageID, session_id: input.sessionID, name: input.name })
    .onConflictDoNothing()
    .returning({ messageID: SessionCommandTable.message_id })
    .get()
    .pipe(Effect.orDie)

export const get = (db: Database.Interface["db"], messageID: SessionMessage.ID) =>
  db.select().from(SessionCommandTable).where(eq(SessionCommandTable.message_id, messageID)).get().pipe(Effect.orDie)

/** The original admission may still be queued or already projected as a message. */
export const hasAdmission = (db: Database.Interface["db"], messageID: SessionMessage.ID, sequence: number) =>
  db
    .get<{ attached: number }>(
      sql`
      select exists (
        select 1 from session_inbox where id = ${messageID} and admission_seq = ${sequence}
        union all
        select 1 from session_message where id = ${messageID} and admission_seq = ${sequence}
      ) as attached
    `,
    )
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.attached === 1),
    )

export const dispatched = (db: Database.Interface["db"], messageID: SessionMessage.ID) =>
  db
    .update(SessionCommandTable)
    .set({ dispatched: true })
    .where(eq(SessionCommandTable.message_id, messageID))
    .run()
    .pipe(Effect.orDie)

/** Release only failures known to precede admission and external command work. */
export const releaseUnstarted = (db: Database.Interface["db"], messageID: SessionMessage.ID) =>
  db
    .delete(SessionCommandTable)
    .where(
      and(
        eq(SessionCommandTable.message_id, messageID),
        eq(SessionCommandTable.dispatched, false),
        isNull(SessionCommandTable.admission_seq),
      ),
    )
    .run()
    .pipe(Effect.orDie)

/** Runs only on live Inbox admission. Replay or a plain prompt cannot attach to a command reservation. */
export const admitted = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  input: { readonly sessionID: Session.ID; readonly messageID: SessionMessage.ID },
  sequence: number,
) {
  const invocation = yield* Current
  if (invocation?.sessionID !== input.sessionID || invocation.messageID !== input.messageID) return
  yield* db
    .update(SessionCommandTable)
    .set({ admission_seq: sequence })
    .where(and(eq(SessionCommandTable.message_id, input.messageID), isNull(SessionCommandTable.admission_seq)))
    .run()
    .pipe(Effect.orDie)
})

/** Once the execution settles, a later wake cannot answer its unfinished commands. Queued inputs can still run. */
export const abandonDelivered = (db: Database.Interface["db"], sessionID: Session.ID, terminalSequence: number) =>
  db
    .update(SessionCommandTable)
    .set({ abandoned: true })
    .where(
      and(
        eq(SessionCommandTable.session_id, sessionID),
        eq(SessionCommandTable.abandoned, false),
        isNull(SessionCommandTable.completed_message_id),
        exists(
          db
            .select({ id: SessionMessageTable.id })
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.id, SessionCommandTable.message_id),
                eq(SessionMessageTable.session_id, sessionID),
                eq(SessionMessageTable.admission_seq, SessionCommandTable.admission_seq),
                lt(SessionMessageTable.seq, terminalSequence),
              ),
            ),
        ),
      ),
    )
    .run()
    .pipe(Effect.orDie)

class AlreadyClaimed extends Data.TaggedError("CommandCompletion.AlreadyClaimed") {}

export const finishStep = Effect.fn("SessionCommandCompletion.finishStep")(function* (
  db: Database.Interface["db"],
  bus: Bus.Interface,
  step: SessionEvent.Step.Ended["data"],
  completesCommand: boolean,
) {
  const pending =
    completesCommand &&
    (yield* db
      .select({
        messageID: SessionCommandTable.message_id,
        sequence: SessionCommandTable.admission_seq,
        name: SessionCommandTable.name,
        completed: SessionCommandTable.completed_message_id,
      })
      .from(SessionCommandTable)
      .innerJoin(
        SessionMessageTable,
        and(
          eq(SessionMessageTable.id, SessionCommandTable.message_id),
          eq(SessionMessageTable.session_id, SessionCommandTable.session_id),
          eq(SessionMessageTable.admission_seq, SessionCommandTable.admission_seq),
        ),
      )
      .where(
        and(
          eq(SessionCommandTable.session_id, step.sessionID),
          eq(SessionCommandTable.abandoned, false),
          // A newer user prompt supersedes the command, even when neither is in the compacted window.
          sql`not exists (
            select 1 from session_message as newer
            where newer.session_id = ${step.sessionID} and newer.type = 'user' and newer.seq > ${SessionMessageTable.seq}
          )`,
        ),
      )
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie))
  if (pending && pending.sequence !== null && pending.completed === null) {
    const messageID = pending.messageID
    const sequence = pending.sequence
    const committed = yield* bus
      .publishAll(
        [
          [SessionEvent.Step.Ended, step],
          [
            SessionEvent.CommandCompleted,
            {
              sessionID: step.sessionID,
              messageID,
              assistantMessageID: step.assistantMessageID,
              name: pending.name,
            },
            {
              commit: () =>
                db
                  .update(SessionCommandTable)
                  .set({ completed_message_id: step.assistantMessageID })
                  .where(
                    and(
                      eq(SessionCommandTable.message_id, messageID),
                      eq(SessionCommandTable.session_id, step.sessionID),
                      eq(SessionCommandTable.admission_seq, sequence),
                      eq(SessionCommandTable.abandoned, false),
                      isNull(SessionCommandTable.completed_message_id),
                      exists(
                        db
                          .select({ id: SessionMessageTable.id })
                          .from(SessionMessageTable)
                          .where(
                            and(
                              eq(SessionMessageTable.id, messageID),
                              eq(SessionMessageTable.session_id, step.sessionID),
                              eq(SessionMessageTable.admission_seq, sequence),
                            ),
                          ),
                      ),
                    ),
                  )
                  .returning({ id: SessionCommandTable.message_id })
                  .get()
                  .pipe(
                    Effect.orDie,
                    Effect.flatMap((row) => (row ? Effect.void : new AlreadyClaimed())),
                  ),
            },
          ],
        ],
        { retain: true },
      )
      .pipe(
        Effect.as(true),
        Effect.catchTag("CommandCompletion.AlreadyClaimed", () => Effect.succeed(false)),
      )
    if (committed) return
  }
  yield* bus.publish(SessionEvent.Step.Ended, step)
})
