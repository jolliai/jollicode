export * as JolliEgressState from "./egress-state.js"

import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import type { Session } from "@opencode/schema/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Database } from "../../database/database.js"
import type { SessionAdmission } from "../../session/admission.js"
import { SessionAdmissionTable, SessionMessageTable, SessionTable } from "../../session/sql.js"
import { JolliSessionEgressTable } from "./sql.js"

export interface Ancestor {
  readonly sessionID: Session.ID
  readonly fork: boolean
}

export interface VisibleAncestor extends Ancestor {
  readonly through: number
  readonly studentThrough?: number
}

const maxAncestors = 32

/** A fork's own student input can reopen its outlets across a delegation. Only the copied
 * delegated prompt can attest to which student text the parent had already seen. */
export const visibleAncestors = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  lineage: readonly Ancestor[],
  accepted: number | undefined,
  delegated: SessionAdmission.Delegation["watermarks"],
) {
  const parent = lineage.findIndex((source) => !source.fork)
  if (accepted === undefined || parent <= 0) {
    const visible = new Map(delegated?.map((item) => [item.sessionID, item]))
    return lineage.map(
      (source): VisibleAncestor => ({
        ...source,
        through: parent === -1 ? (accepted ?? 0) : 0,
        ...visible.get(source.sessionID),
      }),
    )
  }

  const child = lineage[parent - 1].sessionID
  const copied = yield* db
    .select({ proof: SessionAdmissionTable.delegation })
    .from(SessionMessageTable)
    .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "user"),
        eq(SessionAdmissionTable.session_id, child),
        eq(SessionAdmissionTable.origin, "agent"),
        isNotNull(SessionAdmissionTable.delegation),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .get()
  const original = yield* db
    .select({ sessionID: SessionAdmissionTable.session_id })
    .from(SessionAdmissionTable)
    .where(eq(SessionAdmissionTable.sequence, accepted))
    .get()
  const inherited = copied?.proof?.parentSessionID === lineage[parent].sessionID ? copied.proof.watermarks : undefined
  const visible = new Map(inherited?.map((item) => [item.sessionID, item]))
  return lineage.map((source, index): VisibleAncestor => {
    if (index < parent) return { ...source, through: accepted }
    const watermark = visible.get(source.sessionID)
    const through = original?.sessionID === child ? (watermark?.through ?? 0) : accepted
    const studentThrough = watermark?.studentThrough ?? watermark?.through ?? 0
    return { ...source, through, studentThrough }
  })
})

/** Callers supply the native provenance snapshot accepted by a primary gateway response. */
export function make(database: Database.Interface) {
  return {
    lineage: Effect.fnUntraced(function* (sessionID: Session.ID) {
      const visited = new Set([sessionID])
      const ancestors: Ancestor[] = []
      let id = sessionID
      while (true) {
        const session = yield* database.db
          .select({
            source: SessionTable.source_session_id,
            parent: SessionTable.parent_id,
            fork: SessionTable.fork_session_id,
          })
          .from(SessionTable)
          .where(eq(SessionTable.id, id))
          .get()
          .pipe(Effect.orDie)
        if (!session || (session.parent && session.fork)) return
        const source = session.fork ?? session.parent
        if (source !== session.source) return
        if (source === null) return ancestors
        if (visited.has(source) || ancestors.length >= maxAncestors) return
        ancestors.push({ sessionID: source, fork: session.fork !== null })
        visited.add(source)
        id = source
      }
    }),
    ancestorClosed: Effect.fnUntraced(function* (ancestors: ReadonlyArray<VisibleAncestor>) {
      if (ancestors.length === 0) return false
      const visible = new Map(ancestors.map((ancestor) => [ancestor.sessionID, ancestor.through]))
      const rows = yield* database.db
        .select({ sessionID: JolliSessionEgressTable.session_id, closed: JolliSessionEgressTable.closed })
        .from(JolliSessionEgressTable)
        .where(inArray(JolliSessionEgressTable.session_id, [...visible.keys()]))
        .all()
        .pipe(Effect.orDie)
      return rows.some((row) => row.closed > 0 && (visible.get(row.sessionID) ?? 0) <= row.closed)
    }),
    read: (sessionID: Session.ID) =>
      database.db
        .select()
        .from(JolliSessionEgressTable)
        .where(eq(JolliSessionEgressTable.session_id, sessionID))
        .get()
        .pipe(Effect.orDie),
    markSeen: (sessionID: Session.ID, accepted: { readonly first: number; readonly through: number }) =>
      database.db
        .insert(JolliSessionEgressTable)
        .values({ session_id: sessionID, first: accepted.first, seen: accepted.through, closed: 0 })
        .onConflictDoUpdate({
          target: JolliSessionEgressTable.session_id,
          // The first admission never changes; delayed responses only advance seen.
          set: { seen: sql`max(${JolliSessionEgressTable.seen}, excluded.seen)` },
        })
        .returning()
        .get()
        .pipe(Effect.orDie),
    close: (sessionID: Session.ID, through: number) =>
      database.db
        .update(JolliSessionEgressTable)
        .set({ closed: sql`max(${JolliSessionEgressTable.closed}, ${through})` })
        // An unaccepted input cannot close or reopen an outlet. Missing state stays unknown.
        .where(and(eq(JolliSessionEgressTable.session_id, sessionID), gte(JolliSessionEgressTable.seen, through)))
        .returning()
        .get()
        .pipe(Effect.orDie),
  }
}

export class Service extends Context.Service<Service, ReturnType<typeof make>>()("@opencode/JolliEgressState") {}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.effect(Service, Effect.map(Database.Service, make)),
  deps: [Database.node],
})
