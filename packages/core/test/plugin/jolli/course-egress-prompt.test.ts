import { expect, test } from "bun:test"
import path from "node:path"
import { eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import { Global } from "@opencode/util/global"
import { Project } from "@opencode/schema/project"
import { Session } from "@opencode/schema/session"
import { SessionMessage } from "@opencode/schema/session-message"
import { AbsolutePath } from "@opencode/schema/schema"
import { Database } from "@opencode/core/database/database"
import { InstructionState } from "@opencode/core/session/instruction-state"
import { Instructions } from "@opencode/core/instructions/index"
import { ProjectTable } from "../../../src/project/sql.js"
import { InstructionBlobTable, SessionTable } from "../../../src/session/sql.js"
import { JolliSessionPromptTable } from "../../../src/plugin/jolli/sql.js"
import {
  copyPrompts,
  promptEvidence,
  PromptAttempt,
  recordPrompt,
} from "../../../src/plugin/jolli/course-egress-prompt.js"
import { scan, scanDelegated, scanSources } from "../../../src/plugin/jolli/course-egress-evidence.js"
import { JolliEgressRuleStore } from "../../../src/plugin/jolli/egress-rule-store.js"
import { tmpdir } from "../../fixture/tmpdir.js"
import { shown } from "./prompt-fixture.js"

const session = Session.ID.make("ses_prompt")
const fork = Session.ID.make("ses_copy")
const id = SessionMessage.ID.make("msg_prompt")
const copy = SessionMessage.ID.make("msg_copy")

function run<A, E>(path: string, check: (db: Database.Interface["db"]) => Effect.Effect<A, E, Database.Service>) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const database = yield* Database.Service
      return yield* check(database.db)
    }).pipe(
      Effect.provide(Database.layer({ path })),
      Effect.provideService(Global.Service, Global.make({})),
      Effect.scoped,
    ),
  )
}

const seed = Effect.fnUntraced(function* (db: Database.Interface["db"]) {
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  for (const [sessionID, messageID] of [
    [session, id],
    [fork, copy],
  ] as const) {
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, directory: "/project", slug: "fixture", version: "test" })
      .run()
    // Legacy inline answers must be checked just like current split parts.
    yield* db.run(sql`insert into session_message(id,session_id,type,seq,time_created,time_updated,data)
      values (${messageID},${sessionID},'assistant',1,0,0,'{"content":[{"type":"text","text":"Marker9123"}]}')`)
  }
})

for (const outcome of ["success", "prewrite", "confirm", "interrupted", "partial declaration"] as const) {
  test("only the producing attempt counts after a fork or reopening: " + outcome, async () => {
    await using dir = await tmpdir()
    const file = path.join(dir.path, "course.db")
    await run(file, (db) =>
      Effect.gen(function* () {
        yield* seed(db)
        const attempt: PromptAttempt = {}
        const prepare = (text: string) =>
          recordPrompt(db, session, id, [text], {
            definitions: [],
            incomplete: outcome === "partial declaration",
          }).pipe(Effect.provideService(PromptAttempt, attempt))
        yield* prepare("TOKEN=Marker9111")
        expect(attempt.confirm).toBeDefined()
        if (outcome === "prewrite")
          yield* db.run(
            sql`create trigger fail_insert before insert on jolli_session_prompt begin select raise(abort,'test'); end`,
          )
        if (outcome === "confirm")
          yield* db.run(
            sql`create trigger fail_update before update on jolli_session_prompt begin select raise(abort,'test'); end`,
          )
        const current = yield* prepare("TOKEN=Marker9123")
        if (outcome === "prewrite") {
          expect(attempt.confirm).toBeUndefined()
          expect(current.incomplete).toBe(true)
        }
        if (attempt.confirm && outcome !== "interrupted") yield* attempt.confirm
        yield* copyPrompts(db, fork, new Map([[id, copy]]))
      }),
    )
    await run(file, (db) =>
      Effect.gen(function* () {
        for (const target of [session, fork]) {
          expect((yield* promptEvidence(db, [target]))[0]).toMatchObject({
            incomplete: outcome !== "success",
            sources: outcome === "success" || outcome === "partial declaration" ? ["TOKEN=Marker9123"] : [],
          })
        }
      }),
    )
  })
}

test("checks empty snapshots and ignores empty text placeholders", () =>
  run(":memory:", (db) =>
    Effect.gen(function* () {
      yield* seed(db)
      yield* shown(session, id)
      yield* db.run(
        sql`update session_message set data='{"content":[{"type":"text","text":""},{"type":"reasoning","text":""}]}' where id=${copy}`,
      )
      expect(yield* promptEvidence(db, [session, fork])).toEqual([
        { sessionID: session, incomplete: false, sources: [] },
        { sessionID: fork, incomplete: false, sources: [] },
      ])
      yield* db.delete(SessionTable).where(eq(SessionTable.id, session)).run()
      expect(yield* db.select().from(JolliSessionPromptTable).all()).toHaveLength(0)
    }),
  ))

for (const count of [1, 105]) {
  test("a missing blob preserves other matches across " + count + " prompt segments", () =>
    run(":memory:", (db) =>
      Effect.gen(function* () {
        yield* seed(db)
        const missing = "omitted"
        const texts = [missing, ...Array.from({ length: count }, (_, i) => "Instruction " + i), "TOKEN=Marker9123"]
        yield* shown(session, id, texts)
        yield* shown(fork, copy, texts)
        expect(yield* db.select().from(InstructionBlobTable).all()).toHaveLength(texts.length)
        yield* db
          .delete(InstructionBlobTable)
          .where(eq(InstructionBlobTable.hash, Instructions.hash([missing])))
          .run()
        const evidence = yield* promptEvidence(db, [session, fork])
        for (const group of evidence) expect(group.sources).toHaveLength(texts.length - 1)
        const rules = JolliEgressRuleStore.bundled()!
        const checked = scanDelegated(
          scanSources({ student: [], sources: [], incomplete: false }, rules),
          evidence.map((group) => ({ ...group, student: [] })),
          rules,
        )
        const check = (value: string) =>
          scan(checked, { tool: "fetch", parts: ["https://example.test/" + value], incomplete: false }, rules)
        expect(check("Marker9123")).toBe("matched-incomplete")
        expect(check("notes")).toBe("unchecked")
        yield* InstructionState.initialize(db, session, 1, { "test/context": Instructions.hash([missing]) })
        const baseline = yield* Effect.exit(InstructionState.initial(db, session, []))
        expect(baseline._tag).toBe("Failure")
        if (baseline._tag === "Failure") expect(String(baseline.cause)).toContain("Instruction blob not found")
      }),
    ),
  )
}
