import { expect, test } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { JolliCourseSourceEvidence } from "@opencode/core/plugin/jolli/course-source-evidence"
import { JolliCourseToolEvidence } from "@opencode/core/plugin/jolli/course-tool-evidence"
import { ToolOutput } from "@opencode/core/tool-output"
import { JolliSources } from "@opencode/jolli/sources"
import type { SessionMessage } from "@opencode/schema/session-message"
import { Global } from "@opencode/util/global"
import { DateTime, Deferred, Effect, Schema } from "effect"
import { TestClock } from "effect/testing"
import { withTempDir } from "../../fixture/tmpdir.js"
import { it } from "../../lib/effect.js"

const tool = JolliSources.MATERIAL_TOOLS[1]
const text = JSON.stringify({ id: 11, title: "Course handout", lines: [{ text: "Area is length times width." }] })
const evidence = [
  { kind: "material", materialId: "11", title: "Course handout", text: "Area is length times width." },
] satisfies JolliSources.Evidence[]
const metadataOf = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))
const part = (metadata?: unknown) =>
  ({
    type: "tool",
    name: tool,
    id: "call-1",
    time: { created: DateTime.makeUnsafe(0) },
    state: {
      status: "completed",
      input: {},
      content: [{ type: "text", text }],
      metadata: metadata === undefined ? undefined : metadataOf(metadata),
    },
  }) satisfies SessionMessage.AssistantTool

test("stores a v1 evidence array separately from its private call binding", () => {
  const metadata = JolliCourseToolEvidence.capture(tool, "call-1", { content: [{ type: "text", text }] })
  expect(metadata?.evidence).toEqual(evidence)
  expect(metadata?.jolliEvidenceProof).toMatchObject({ version: 1, tool, callID: "call-1" })
  expect(JolliCourseToolEvidence.read(part(metadata))).toEqual(evidence)
})

test("reads bounded v1 history without a proof and still parses old parts with no evidence", () => {
  expect(JolliCourseToolEvidence.read(part({ evidence }))).toEqual(evidence)
  expect(JolliSources.turnCandidates(JolliCourseSourceEvidence.toolEvidence(part()))).toHaveLength(1)
  expect(JolliCourseToolEvidence.read(part({ evidence: [...evidence, { kind: "unrecognized" }] }))).toEqual(evidence)
  expect(JolliCourseToolEvidence.read(part({ evidence: Array.from({ length: 25 }, () => evidence[0]) }))).toEqual([])
  expect(JolliCourseToolEvidence.read(part({ evidence: [{ ...evidence[0], text: "x".repeat(33 * 1024) }] }))).toEqual(
    [],
  )
})

test("rejects broken private bindings instead of accepting their evidence as legacy history", () => {
  const metadata = JolliCourseToolEvidence.capture(tool, "call-1", { content: [{ type: "text", text }] })
  if (!metadata) throw new Error("Expected evidence metadata")
  for (const changed of [
    { ...metadata.jolliEvidenceProof, version: 2 },
    { ...metadata.jolliEvidenceProof, tool: "other-tool" },
    { ...metadata.jolliEvidenceProof, callID: "other-call" },
    { ...metadata.jolliEvidenceProof, prefix: "changed" },
    null,
  ]) {
    const result = part({ ...metadata, jolliEvidenceProof: changed })
    expect(JolliCourseToolEvidence.read(result)).toEqual([])
    expect(JolliSources.turnCandidates(JolliCourseSourceEvidence.toolEvidence(result))).toEqual([])
  }
})

test("keeps evidence from the first text after an image when a large result is truncated", () => {
  const large = JSON.stringify({ id: 11, title: "Course handout", lines: [{ text: "Area. ".repeat(12_000) }] })
  const metadata = JolliCourseToolEvidence.capture(tool, "call-1", {
    content: [
      { type: "image", data: "fixture" },
      { type: "text", text: large },
    ],
  })
  const result: SessionMessage.AssistantTool = {
    ...part(metadata),
    state: {
      status: "completed",
      input: {},
      metadata: metadataOf(metadata),
      content: [
        { type: "file", uri: "data:image/png;base64,eA==", mime: "image/png" },
        { type: "text", text: large.slice(0, 50 * 1024) + "[truncated]" },
      ],
    },
  }
  expect(JolliSources.turnCandidates(JolliCourseSourceEvidence.toolEvidence(result))).toHaveLength(1)
  expect(JolliCourseToolEvidence.read({ ...result, id: "other-call" })).toEqual([])
})

for (const bytes of [32 * 1024, 32 * 1024 + 1]) {
  it.live(`round-trips Unicode evidence at the ${bytes} byte array boundary through native truncation`, () =>
    withTempDir((tmp) =>
      Effect.gen(function* () {
        const material = (last: string) =>
          JSON.stringify({
            id: 11,
            title: "Course handout",
            passages: Array.from({ length: 9 }, (_, index) => ({
              lines: [{ text: index < 8 ? "汉".repeat(1200) + "x".repeat(6000) : last }],
            })),
          })
        const remaining =
          bytes -
          Buffer.byteLength(
            JSON.stringify(JolliSources.evidenceOf(tool, { content: [{ type: "text", text: material("x") }] })),
          ) +
          1
        const text = material("汉".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3))
        expect(
          Buffer.byteLength(JSON.stringify(JolliSources.evidenceOf(tool, { content: [{ type: "text", text }] }))),
        ).toBe(bytes)
        const metadata = JolliCourseToolEvidence.capture(tool, "call-1", { content: [{ type: "text", text }] })
        if (!metadata) return yield* Effect.die("Expected evidence metadata")
        expect(metadata.evidence).toHaveLength(bytes === 32 * 1024 ? 9 : 8)
        expect(Buffer.byteLength(JSON.stringify(metadata.evidence))).toBeLessThanOrEqual(32 * 1024)
        const output = yield* ToolOutput.Service
        const bounded = yield* output.truncate({
          content: [
            { type: "file", uri: "data:image/png;base64,eA==", mime: "image/png" },
            { type: "text", text },
          ],
          metadata,
        })
        expect(bounded.metadata).toMatchObject({ truncated: true, ...metadata })
        const first = bounded.content[0]
        if (!first) return yield* Effect.die("Expected bounded content")
        const firstText = bounded.content.find((item) => item.type === "text")
        expect(firstText?.text.slice(0, 1024)).toBe(text.slice(0, 1024))
        const persisted: SessionMessage.AssistantTool = {
          ...part(),
          state: {
            status: "completed",
            input: {},
            content: [first, ...bounded.content.slice(1)],
            metadata: metadataOf(bounded.metadata),
          },
        }
        expect(JolliCourseToolEvidence.read(persisted)).toEqual(metadata.evidence)
        expect(JolliCourseToolEvidence.read(persisted)?.length).toBeGreaterThan(0)
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(ToolOutput.node, [Global.node.replace(Global.layerWith({ data: tmp.path }))]),
        ),
      ),
    ),
  )
}

it.effect("prefetches beside the tool, shares pending reads, and uses a 60 second success cache", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const switchCache = yield* JolliCourseToolEvidence.citationSwitch()
    const reads = { count: 0 }
    const read = Effect.gen(function* () {
      reads.count++
      yield* Deferred.await(gate)
      return false
    })
    yield* switchCache.prefetch("A:course", read)
    expect(reads.count).toBe(1)
    expect(yield* switchCache.read("A:course")).toBeUndefined()
    yield* switchCache.prefetch("A:course", read)
    expect(reads.count).toBe(1)
    yield* Deferred.succeed(gate, undefined)
    yield* Effect.yieldNow
    expect(yield* switchCache.read("A:course")).toBe(false)
    yield* TestClock.adjust("59 seconds")
    yield* switchCache.prefetch("A:course", read)
    expect(reads.count).toBe(1)
    yield* TestClock.adjust("1 second")
    yield* switchCache.prefetch("A:course", Effect.succeed(true))
    expect(yield* switchCache.read("A:course")).toBe(true)
    expect(yield* switchCache.read("B:course")).toBeUndefined()
  }),
)

it.effect("cools down unknown and failed switch reads for 10 seconds", () =>
  Effect.gen(function* () {
    const switchCache = yield* JolliCourseToolEvidence.citationSwitch()
    const reads = { count: 0 }
    const read = Effect.sync(() => {
      reads.count++
      return undefined
    })
    yield* switchCache.prefetch("A", read)
    expect(yield* switchCache.read("A")).toBeUndefined()
    yield* TestClock.adjust("9 seconds")
    yield* switchCache.prefetch("A", read)
    expect(reads.count).toBe(1)
    yield* TestClock.adjust("1 second")
    yield* switchCache.prefetch("A", read)
    expect(reads.count).toBe(2)
    yield* switchCache.prefetch("failed", Effect.die("offline"))
    yield* switchCache.prefetch("failed", Effect.succeed(false))
    expect(yield* switchCache.read("failed")).toBeUndefined()
    yield* TestClock.adjust("10 seconds")
    yield* switchCache.prefetch("failed", Effect.succeed(false))
    expect(yield* switchCache.read("failed")).toBe(false)
  }),
)
