export * as SessionAdmission from "./admission.js"

import { and, asc, desc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm"
import { Context, Effect, Option } from "effect"
import { Event } from "@opencode/schema/event"
import type { TypedText } from "@opencode/jolli/typed-text"
import type { Session } from "@opencode/schema/session"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import { SessionMessage } from "@opencode/schema/session-message"
import type { Tool } from "@opencode/schema/tool"
import { Hash } from "@opencode/util/hash"
import { Database } from "../database/database.js"
import type { Bus } from "../bus.js"
import { JolliSessionBinding } from "../plugin/jolli/session-binding.js"
import type { SubagentResult } from "../job/recovery.js"
import { SessionBlob } from "./blob.js"
import { SessionCommandCompletion } from "./command-completion.js"
import { SessionAdmissionTable, SessionMessageTable, SessionTable } from "./sql.js"

/** Host facts, deliberately absent from prompt payloads, metadata and durable events. */
export type Origin = "interactive" | "agent" | "automation" | "unknown" | "import"

export interface Delegation {
  /** An agent() prompt may include results of tools without their own history rows. */
  readonly script?: true
  /** A background script may finish after the parent execute row has been reverted. */
  readonly jobID?: string
  /** Forks preserve this sequence even when a revert removes the original assistant message. */
  readonly parentSeq?: number
  /** Exact end of a Code Mode agent() call, including structured answers. */
  readonly answerID?: SessionMessage.ID
  /** Only the parent request that issued this prompt can attest to the inputs it saw. */
  readonly watermarks?: ReadonlyArray<{
    readonly sessionID: Session.ID
    readonly through: number
    /** A fork can reopen its own outlets without seeing later student text in the delegated parent. */
    readonly studentThrough?: number
  }>
  readonly parentSessionID: Session.ID
  readonly assistantMessageID: SessionMessage.ID
  readonly toolCallID: Tool.CallID
}

export interface SubagentReport {
  /** Child history visible when a notice without a final answer was admitted. */
  readonly through?: number
  readonly childSessionID: Session.ID
  readonly result?: SubagentResult
}

export interface CommandText {
  readonly name: string
  readonly digest: string
  readonly ranges: ReadonlyArray<TypedText.Range>
}

interface CommandInput {
  readonly sessionID: Session.ID
  readonly messageID?: SessionMessage.ID
  readonly name: string
  readonly text: string
}

interface Attribution {
  readonly origin: Origin
  readonly delegation?: Delegation
  readonly report?: SubagentReport
  readonly command?: CommandText
}

class InteractiveCommand extends Context.Service<InteractiveCommand, CommandInput>()(
  "@opencode/SessionAdmission/InteractiveCommand",
) {}

class Source extends Context.Service<
  Source,
  Attribution & { readonly messageID: SessionMessage.ID; readonly sessionID?: Session.ID }
>()("@opencode/SessionAdmission/Source") {}

class Projection extends Context.Service<Projection, Attribution & { readonly eventID: Event.ID }>()(
  "@opencode/SessionAdmission/Projection",
) {}

/** Only trusted host dispatchers may grant this capability; HTTP request data cannot grant it. */
export const withOrigin = <A, E, R>(
  origin: Exclude<Origin, "import">,
  messageID: SessionMessage.ID,
  effect: Effect.Effect<A, E, R>,
) => effect.pipe(Effect.provideService(Source, { origin, messageID }))

/** Trusted host producers bind generated notices to a fresh identity, never to a caller's ambient student scope. */
export const withAutomation = <A, E, R>(
  input: { readonly sessionID: Session.ID; readonly id?: SessionMessage.ID },
  send: (id: SessionMessage.ID) => Effect.Effect<A, E, R>,
) => {
  const messageID = input.id ?? SessionMessage.ID.create()
  return Effect.gen(function* () {
    const source = Option.getOrUndefined(yield* Effect.serviceOption(Source))
    if (source?.command && source.messageID === messageID && source.sessionID === input.sessionID)
      return yield* send(messageID)
    return yield* send(messageID).pipe(
      Effect.provideService(Source, { origin: "automation", sessionID: input.sessionID, messageID }),
    )
  })
}

/** A native host event's local commit records provenance atomically; replay never runs this callback. */
export const automation = (db: Database.Interface["db"], sessionID: Session.ID, options: Bus.PublishOptions = {}) => {
  const id = options.id ?? Event.ID.create()
  const messageID = SessionMessage.ID.fromEvent(id)
  return {
    ...options,
    id,
    commit: (seq: number) =>
      Effect.gen(function* () {
        const row = yield* db
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, messageID)))
          .get()
          .pipe(Effect.orDie)
        if (row) {
          const admission = yield* withOrigin(
            "automation",
            messageID,
            locally(
              { eventID: id, messageID, sessionID },
              project(db, { eventID: id, messageID, sessionID, type: "synthetic" }),
            ),
          )
          yield* db
            .update(SessionMessageTable)
            .set({ admission_seq: admission })
            .where(eq(SessionMessageTable.id, messageID))
            .run()
            .pipe(Effect.orDie)
        }
        if (options.commit) yield* options.commit(seq)
      }),
  }
}

export const withInteractiveCommand = <A, E, R>(input: CommandInput, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(InteractiveCommand, input))

export const signedCommand = Effect.fnUntraced(function* (input: CommandInput) {
  const signed = Option.getOrUndefined(yield* Effect.serviceOption(InteractiveCommand))
  return (
    !!signed &&
    input.messageID !== undefined &&
    signed.messageID === input.messageID &&
    signed.sessionID === input.sessionID &&
    signed.name === input.name &&
    signed.text === input.text
  )
})

/** Only the host's own expanders can mark preserved typing in a signed command's prompt. */
export const withExpandedCommand = Effect.fnUntraced(function* <A, E, R>(
  input: CommandInput,
  expanded: TypedText.Info,
  effect: Effect.Effect<A, E, R>,
) {
  if (!input.messageID || !(yield* signedCommand(input))) return yield* effect
  return yield* effect.pipe(
    Effect.provideService(Source, {
      origin: "interactive",
      sessionID: input.sessionID,
      messageID: input.messageID,
      command: { name: input.name, digest: Hash.sha256(expanded.text), ranges: expanded.ranges },
    }),
  )
})

export const commandRanges = (command: CommandText, text: string) =>
  command.digest === Hash.sha256(text) ? command.ranges : undefined

/** The built-in subagent dispatcher records which accepted parent call supplied this exact child input. */
export const withDelegation = <A, E, R>(
  input: { readonly sessionID: Session.ID; readonly messageID: SessionMessage.ID; readonly delegation: Delegation },
  effect: Effect.Effect<A, E, R>,
) => effect.pipe(Effect.provideService(Source, { ...input, origin: "agent" }))

/** The Code Mode host records this boundary before returning a value to the program. */
export const answered = (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  inputID: SessionMessage.ID,
  answerID: SessionMessage.ID,
) =>
  db
    .update(SessionAdmissionTable)
    .set({ delegation: sql`json_set(${SessionAdmissionTable.delegation}, '$.answerID', ${answerID})` })
    .where(
      and(
        eq(SessionAdmissionTable.session_id, sessionID),
        eq(SessionAdmissionTable.message_id, inputID),
        eq(SessionAdmissionTable.origin, "agent"),
        isNotNull(SessionAdmissionTable.delegation),
      ),
    )
    .run()
    .pipe(Effect.orDie)

export const withSubagentReport = <A, E, R>(
  input: { readonly sessionID: Session.ID; readonly messageID: SessionMessage.ID; readonly report: SubagentReport },
  effect: Effect.Effect<A, E, R>,
) => effect.pipe(Effect.provideService(Source, { ...input, origin: "agent" }))

const sourceFor = Effect.fnUntraced(function* (input: {
  readonly messageID: SessionMessage.ID
  readonly sessionID: Session.ID
}) {
  const source = Option.getOrUndefined(yield* Effect.serviceOption(Source))
  if (source?.messageID === input.messageID && (source.sessionID === undefined || source.sessionID === input.sessionID))
    return source
})

/** Synthetic input is generated by the host or a recorded child report. */
export const trustedSynthetic = Effect.fnUntraced(function* (
  sessionID: Session.ID,
  messageID: SessionMessage.ID,
  text: string,
) {
  const source = yield* sourceFor({ messageID, sessionID })
  if (source?.origin === "automation") return true
  if (source?.origin === "agent") return source.report !== undefined
  return (
    source?.origin === "interactive" &&
    source.command !== undefined &&
    commandRanges(source.command, text) !== undefined
  )
})

/** Authorization comes from the exact host Source capability, never from prompt metadata. */
export const trustedPromptOrigin = Effect.fnUntraced(function* (
  sessionID: Session.ID,
  messageID: SessionMessage.ID,
  text: string,
) {
  const source = yield* sourceFor({ messageID, sessionID })
  if (source?.origin === "automation") return source.origin
  if (source?.origin === "agent" && source.delegation !== undefined) return source.origin
  if (source?.origin === "interactive" && (!source.command || commandRanges(source.command, text) !== undefined))
    return source.origin
})

/** Bind one fresh local admission to its event. Replay never carries this process-local capability. */
export const locally = Effect.fn("SessionAdmission.locally")(function* <A, E, R>(
  input: { readonly eventID: Event.ID; readonly messageID: SessionMessage.ID; readonly sessionID: Session.ID },
  effect: Effect.Effect<A, E, R>,
) {
  const source = yield* sourceFor(input)
  return yield* effect.pipe(
    Effect.provideService(Projection, {
      eventID: input.eventID,
      origin: source?.origin ?? "unknown",
      delegation: source?.delegation,
      report: source?.report,
      command: source?.command,
    }),
  )
})

/** Called by the native Inbox projector, inside the same SQLite event transaction. */
export const project = Effect.fn("SessionAdmission.project")(function* (
  db: Database.Interface["db"],
  input: {
    readonly eventID: Event.ID
    readonly messageID: SessionMessage.ID
    readonly sessionID: Session.ID
    readonly type: SessionInbox.Info["type"]
  },
) {
  const projection = Option.getOrUndefined(yield* Effect.serviceOption(Projection))
  const previous = yield* db
    .select({ sequence: SessionAdmissionTable.sequence })
    .from(SessionAdmissionTable)
    .where(eq(SessionAdmissionTable.message_id, input.messageID))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  // Native input identity may be reused after deletion/cancellation. Preserve its existing lifecycle
  // behavior, but never promote a resurrected ID into another trusted student admission.
  const local = projection?.eventID === input.eventID ? projection : undefined
  const parent =
    local?.delegation &&
    (yield* db
      .select({ seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(
        and(
          eq(SessionMessageTable.session_id, local.delegation.parentSessionID),
          eq(SessionMessageTable.id, local.delegation.assistantMessageID),
          eq(SessionMessageTable.type, "assistant"),
        ),
      )
      .get()
      .pipe(Effect.orDie))
  const reportSource =
    local?.report &&
    (yield* db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(
        and(
          eq(SessionTable.id, local.report.childSessionID),
          eq(SessionTable.parent_id, input.sessionID),
          eq(SessionTable.source_session_id, input.sessionID),
        ),
      )
      .get()
      .pipe(Effect.orDie))
  const last =
    reportSource &&
    !local?.report?.result &&
    (yield* db
      .select({ seq: SessionMessageTable.seq })
      .from(SessionMessageTable)
      .where(eq(SessionMessageTable.session_id, reportSource.id))
      .orderBy(desc(SessionMessageTable.seq))
      .limit(1)
      .get()
      .pipe(Effect.orDie))
  const row = yield* db
    .insert(SessionAdmissionTable)
    .values({
      message_id: input.messageID,
      session_id: input.sessionID,
      origin: local ? (previous || (local.report && !reportSource) ? "unknown" : local.origin) : "import",
      delegation: !previous && local?.delegation ? { ...local.delegation, parentSeq: parent?.seq } : undefined,
      report:
        !previous && reportSource && local?.report
          ? local.report.result
            ? local.report
            : { ...local.report, through: last ? last.seq : 0 }
          : undefined,
      command: previous ? undefined : local?.command,
    })
    .returning({ sequence: SessionAdmissionTable.sequence })
    .get()
    .pipe(Effect.orDie)
  if (!row) return yield* Effect.die(new Error("Session admission sequence was not allocated"))
  if (local && (input.type === "user" || input.type === "synthetic"))
    yield* SessionCommandCompletion.admitted(db, input, row.sequence)
  return row.sequence
})

/** Read only promoted delegations addressed to this child and still linked to their original parent. */
export const delegations = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  before?: number,
) {
  const rows = yield* db
    .select({
      messageID: SessionMessageTable.id,
      sequence: SessionAdmissionTable.sequence,
      proof: SessionAdmissionTable.delegation,
      parent: SessionTable.source_session_id,
    })
    .from(SessionMessageTable)
    .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
    .innerJoin(SessionTable, eq(SessionMessageTable.session_id, SessionTable.id))
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "user"),
        eq(SessionAdmissionTable.session_id, sessionID),
        eq(SessionAdmissionTable.origin, "agent"),
        eq(SessionTable.parent_id, SessionTable.source_session_id),
        before === undefined ? undefined : lt(SessionMessageTable.seq, before),
        isNotNull(SessionAdmissionTable.delegation),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row) =>
    row.proof && row.proof.parentSessionID === row.parent
      ? [{ messageID: row.messageID, sequence: row.sequence, proof: row.proof }]
      : [],
  )
})

const snapshotColumns = {
  messageID: SessionMessageTable.id,
  sequence: SessionAdmissionTable.sequence,
  origin: SessionAdmissionTable.origin,
  command: SessionAdmissionTable.command,
}

/** Only promoted messages are evidence. Pending admissions never advance a model's seen watermark. */
export const snapshot = Effect.fn("SessionAdmission.snapshot")(function* (
  sessionID: Session.ID,
  messageIDs?: ReadonlyArray<string>,
) {
  if (messageIDs?.length === 0) return []
  const database = yield* Database.Service
  const rows = yield* database.db
    .select(snapshotColumns)
    .from(SessionMessageTable)
    .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        isNotNull(SessionMessageTable.admission_seq),
        messageIDs === undefined ? undefined : inArray(sql<string>`${SessionMessageTable.id}`, messageIDs),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return rows.map(({ command, ...row }) => (command ? { ...row, command } : row))
})

/** Course requests may omit old, unsigned inputs that are known to have been persisted in this Session. */
export const courseSnapshot = Effect.fn("SessionAdmission.courseSnapshot")(function* (
  db: Database.Interface["db"],
  session: Pick<Session.Info, "id" | "parentID" | "metadata">,
  messageIDs: ReadonlyArray<string>,
) {
  const rows =
    messageIDs.length === 0
      ? []
      : yield* db
          .select({
            ...snapshotColumns,
            type: SessionMessageTable.type,
            missingText: SessionBlob.missingTextAttachment("hydrate"),
          })
          .from(SessionMessageTable)
          .leftJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
          .where(
            and(
              eq(SessionMessageTable.session_id, session.id),
              inArray(sql<string>`${SessionMessageTable.id}`, messageIDs),
            ),
          )
          .orderBy(asc(SessionMessageTable.seq))
          .all()
          .pipe(Effect.orDie)
  const course = yield* JolliSessionBinding.inputProtected(db, session)
  return {
    admissions: rows.flatMap((row) => {
      if (row.sequence === null || row.origin === null) return []
      const source = { messageID: row.messageID, sequence: row.sequence, origin: row.origin }
      return [row.command ? { ...source, command: row.command } : source]
    }),
    missingText: new Set(rows.filter((row) => row.missingText).map((row) => String(row.messageID))),
    omitted: new Set(
      course
        ? rows
            .filter(
              (row) =>
                row.type !== "compaction" &&
                (row.origin === null || row.origin === "unknown" || row.origin === "import"),
            )
            .map((row) => String(row.messageID))
        : [],
    ),
  }
})

/** Read the live course gate and the hook's provenance together, including sessions with no delivered prompt. */
export const snapshotWithTransportGuard = Effect.fn("SessionAdmission.snapshotWithTransportGuard")(function* (
  db: Database.Interface["db"],
  sessionID: Session.ID,
  messageIDs: ReadonlyArray<string>,
) {
  const rows = yield* db
    .select({ ...snapshotColumns, transportRequired: JolliSessionBinding.transportRequired(sessionID) })
    .from(SessionTable)
    // Drive the message join from the requested IDs to use the message primary key.
    .leftJoin(sql`json_each(${JSON.stringify([...new Set(messageIDs)])}) AS wanted`, sql`true`)
    .leftJoin(
      SessionMessageTable,
      and(
        eq(SessionMessageTable.id, sql`wanted.value`),
        eq(SessionMessageTable.session_id, sessionID),
        isNotNull(SessionMessageTable.admission_seq),
      ),
    )
    .leftJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))
    .where(eq(SessionTable.id, sessionID))
    .all()
    .pipe(Effect.orDie)
  return {
    transportRequired: rows[0]?.transportRequired === 1,
    admissions: rows.flatMap((row) => {
      if (row.messageID === null || row.sequence === null || row.origin === null) return []
      const source = { messageID: row.messageID, sequence: row.sequence, origin: row.origin }
      return [row.command ? { ...source, command: row.command } : source]
    }),
  }
})

const interactiveRows = (db: Database.Interface["db"]) =>
  db
    .select({
      messageID: SessionMessageTable.id,
      sequence: SessionAdmissionTable.sequence,
      projectedAt: SessionMessageTable.seq,
    })
    .from(SessionMessageTable)
    .innerJoin(SessionAdmissionTable, eq(SessionMessageTable.admission_seq, SessionAdmissionTable.sequence))

const interactiveIn = (sessionID: Session.ID) =>
  and(
    eq(SessionMessageTable.session_id, sessionID),
    eq(SessionMessageTable.type, "user"),
    eq(SessionAdmissionTable.origin, "interactive"),
  )

/** Delivery order can differ from admission order when a steer passes a queued input. */
export const latestInteractive = (db: Database.Interface["db"], sessionID: Session.ID) =>
  interactiveRows(db)
    .where(interactiveIn(sessionID))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)

export const interactiveMessage = (db: Database.Interface["db"], sessionID: Session.ID, messageID: SessionMessage.ID) =>
  interactiveRows(db)
    .where(and(interactiveIn(sessionID), eq(SessionMessageTable.id, messageID)))
    .get()
    .pipe(Effect.orDie)
