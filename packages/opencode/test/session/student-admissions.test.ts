import { expect, test } from "bun:test"
import { Effect } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { EgressGuard } from "@/jolli/egress-guard"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { admissionFixture } from "../fixture/student-admissions"
import { MessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { eq } from "drizzle-orm"
import { NotFoundError } from "@/storage/storage"
import { ProviderTest } from "../fake/provider"

const model = ProviderTest.model()
const fixture = await admissionFixture()
const run = Effect.runPromise

async function admitted(
  sessionID: SessionID,
  part?: { type: "text"; text: string; ignored?: boolean } | { type: "file"; mime: string; url: string },
): Promise<SessionV1.WithParts> {
  const id = MessageID.ascending()
  const origin = { type: "student" as const, id: MessageID.ascending() }
  await run(fixture.admit(sessionID, id, origin.id))
  return {
    info: {
      role: "user",
      id,
      origin,
      sessionID,
      time: { created: 1 },
      agent: "build",
      model: { providerID: model.providerID, modelID: model.id },
    },
    parts: part ? [{ ...part, id: PartID.ascending(), messageID: id, sessionID }] : [],
  }
}

async function snapshot(sessionID: SessionID, messages: SessionV1.WithParts[], parent?: SessionID) {
  await run(fixture.session(sessionID, parent))
  return run(
    EgressGuard.admissionsForStep(sessionID, messages).pipe(Effect.provideService(Session.Service, fixture.sessions)),
  )
}

test("a child inherits a root input only after the root provider accepted it", async () => {
  const root = SessionID.make("ses_admissions_root")
  const child = SessionID.make("ses_admissions_child")
  const first = await admitted(root, { type: "text", text: "first" })
  const prior = (await snapshot(root, [first])).visible
  expect(prior).toBeGreaterThan(0)
  expect((await snapshot(child, [], root)).visible).toBe(0)
  await run(fixture.admissions.markSeen(root, prior))

  const second = await admitted(root, { type: "text", text: "second" })
  const next = (await snapshot(root, [first, second])).visible
  expect(next).toBeGreaterThan(prior)
  expect((await snapshot(child, [], root)).visible).toBe(prior)
  await run(fixture.admissions.markSeen(root, next))
  // An old response can arrive after the new one.
  await run(fixture.admissions.markSeen(root, prior))
  expect((await snapshot(child, [], root)).visible).toBe(next)
})

test("empty or ignored user input never advances the model-visible admission; an attachment does", async () => {
  const sessionID = SessionID.make("ses_admissions_projection")
  const hidden = [
    await admitted(sessionID),
    await admitted(sessionID, { type: "text", text: "" }),
    await admitted(sessionID, { type: "text", text: "hidden", ignored: true }),
  ]
  expect(await MessageV2.toModelMessages(hidden, model)).toEqual([])
  expect((await snapshot(sessionID, hidden)).visible).toBe(0)

  const attachment = await admitted(sessionID, { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" })
  expect(await MessageV2.toModelMessages([attachment], model)).toHaveLength(1)
  expect((await snapshot(sessionID, [...hidden, attachment])).visible).toBe(
    await run(fixture.admissions.latest(sessionID)),
  )
})

test.each(["missing", "storage failure"] as const)(
  "an unrelated admission only raises the closure floor when ancestry is unavailable (%s)",
  async (failure) => {
    const sessionID = SessionID.make("ses_admissions_unavailable")
    const unrelated = SessionID.make("ses_admissions_unrelated")
    await admitted(unrelated, { type: "text", text: "unrelated" })
    const candidate = await Effect.runPromise(
      EgressGuard.admissionsForStep(sessionID, []).pipe(
        Effect.provideService(Session.Service, {
          ...fixture.sessions,
          get: () =>
            failure === "missing"
              ? Effect.fail(new NotFoundError({ message: "missing" }))
              : Effect.die(new Error("storage failure")),
        }),
      ),
    )
    expect(candidate.visible).toBe(0)
    expect(candidate.closureFloor).toBe(await run(fixture.admissions.latest(unrelated)))
  },
)

test("a reused message ID does not promote an earlier projection to the new admission", async () => {
  const sessionID = SessionID.make("ses_admissions_reused")
  const prior = await admitted(sessionID, { type: "text", text: "first" })
  const next = MessageID.ascending()
  await run(fixture.db.delete(MessageTable).where(eq(MessageTable.id, prior.info.id)).run())
  await run(fixture.admit(sessionID, prior.info.id, next))
  expect((await snapshot(sessionID, [prior])).visible).toBe(0)
  if (prior.info.role !== "user") throw new Error("expected a user input")
  const current = { ...prior, info: { ...prior.info, origin: { type: "student" as const, id: next } } }
  expect((await snapshot(sessionID, [current])).visible).toBe(await run(fixture.admissions.latest(sessionID)))
  expect(
    (await snapshot(sessionID, [{ ...current, info: { ...current.info, id: MessageID.ascending() } }])).visible,
  ).toBe(0)
})

test("only locally copied projections represent an admission, including after a second compaction", async () => {
  const sessionID = SessionID.make("ses_admissions_compaction")
  const original = await admitted(sessionID, { type: "text", text: "keep" })
  if (original.info.role !== "user") throw new Error("expected a user input")
  const first = { ...original, info: { ...original.info, id: MessageID.ascending() } }
  const second = { ...original, info: { ...original.info, id: MessageID.ascending() } }
  await run(fixture.message(sessionID, first.info.id))
  await run(fixture.message(sessionID, second.info.id))
  const sequence = await run(fixture.admissions.latest(sessionID))
  // Importing the origin and then compacting the imported copy cannot establish a local admission.
  await run(fixture.admissions.replay(first.info, second.info.id))
  expect((await snapshot(sessionID, [first, second])).visible).toBe(0)
  await run(fixture.admissions.replay(original.info, first.info.id))
  await run(fixture.admissions.replay(first.info, second.info.id))
  expect((await snapshot(sessionID, [second])).visible).toBe(sequence)
  await run(fixture.db.delete(MessageTable).where(eq(MessageTable.id, original.info.id)).run())
  expect((await snapshot(sessionID, [original, first, second])).visible).toBe(0)
  const next = MessageID.ascending()
  await run(fixture.admit(sessionID, original.info.id, next))
  expect((await snapshot(sessionID, [first, second])).visible).toBe(0)
  const staleID = { ...second, info: { ...second.info, origin: { type: "student" as const, id: next } } }
  expect((await snapshot(sessionID, [staleID])).visible).toBe(0)
})

test("closure survives unrelated admission and refusal pressure until session deletion", async () => {
  const id = SessionID.make("ses_closure_oldest")
  const root = SessionID.make("ses_closure_pressure_parent")
  const first = await admitted(id, { type: "text", text: "first" })
  const floor = await run(fixture.admissions.visible(id, [first]))
  await run(fixture.admissions.closeOutlets(id, floor))
  const next = await admitted(id, { type: "text", text: "continue" })
  const reopened = await run(fixture.admissions.visible(id, [next]))
  await run(fixture.admissions.markSeen(id, reopened))
  const reply = await admitted(root, { type: "text", text: "continue in the child" })
  await run(
    fixture.admissions.visible(root, [reply]).pipe(Effect.flatMap((mark) => fixture.admissions.markSeen(root, mark))),
  )
  await run(
    fixture.db.transaction(() =>
      Effect.forEach(
        Array.from({ length: 1025 }, (_, i) => SessionID.make(`ses_pressure_${i}`)),
        (other) =>
          fixture
            .admit(other, MessageID.ascending(), MessageID.ascending())
            .pipe(Effect.andThen(fixture.admissions.closeOutlets(other, reopened))),
        { discard: true },
      ),
    ),
  )
  expect(await run(fixture.admissions.outletsClosed(id, floor))).toBe(true)
  expect(await run(fixture.admissions.outletsClosed(id, await run(fixture.admissions.visible(id, []))))).toBe(false)
  expect(await run(fixture.admissions.outletsClosed(id, await run(fixture.admissions.seen(root))))).toBe(false)
  await run(fixture.db.delete(SessionTable).where(eq(SessionTable.id, id)).run())
  expect(await run(fixture.admissions.outletsClosed(id, floor))).toBe(false)
})
