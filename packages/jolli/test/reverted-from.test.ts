import { describe, expect, test } from "bun:test"
import { providerIdFor } from "../src/gateway-config.js"
import {
  JOLLI_REVERT_APPLIED_HEADER,
  JOLLI_REVERT_QUEUE_HEADER,
  JOLLI_REVERT_RESULTS_HEADER,
  JOLLI_REVERT_TOOL_INDEX_HEADER,
  JOLLI_REVERTED_FROM_HEADER,
  removedAnchors,
  revertBatch,
  revertHeaders,
  revertMarker,
  settledRevisions,
  type RevertMarker,
  type TranscriptMessage,
} from "../src/reverted-from.js"

const jolli = providerIdFor("openai")

const user = (id: string): TranscriptMessage => ({ id, type: "user", providerID: null, finish: null, failed: false })
const assistant = (id: string, finish: string | null = "stop", providerID = jolli, failed = false) => ({
  id,
  type: "assistant",
  providerID,
  finish,
  failed,
})

const history = [user("msg_u1"), assistant("msg_a1"), user("msg_u2"), assistant("msg_a2")]

const names = (anchors: ReturnType<typeof removedAnchors>) => anchors.map((anchor) => anchor.from)
const results = (entries: ReadonlyArray<{ revision: string; status: string }>) => ({
  [JOLLI_REVERT_RESULTS_HEADER]: encodeURIComponent(JSON.stringify(entries)),
})

describe("committed undo anchors", () => {
  test("a whole cut carries the removed messages in order, the boundary included", () => {
    expect(removedAnchors(history, "msg_u2")).toEqual([{ from: "msg_u2" }, { from: "msg_a2", sourceTurnId: "msg_u2" }])
    expect(names(removedAnchors(history, "msg_u1"))).toEqual(["msg_u1", "msg_a1", "msg_u2", "msg_a2"])
  })

  test("a cut at an assistant message removes that reply too and names its source turn", () => {
    expect(removedAnchors(history, "msg_a1")).toEqual([
      { from: "msg_a1", sourceTurnId: "msg_u1" },
      { from: "msg_u2" },
      { from: "msg_a2", sourceTurnId: "msg_u2" },
    ])
    expect(removedAnchors(history, "msg_missing")).toEqual([])
  })

  test("skips rounds outside Jolli and prompts that never reached a provider", () => {
    const local = [
      user("msg_external"),
      assistant("msg_external_reply", "stop", "openai"),
      { id: "msg_shell", type: "shell", providerID: null, finish: null, failed: false },
      user("msg_no_reply"),
    ]
    expect(names(removedAnchors([...local, ...history], "msg_external"))).toEqual([
      "msg_u1",
      "msg_a1",
      "msg_u2",
      "msg_a2",
    ])
    expect(removedAnchors(local, "msg_external")).toEqual([])
  })

  test("the source turn is the latest user before a reply, even one before the boundary", () => {
    const steered = [user("msg_u1"), user("msg_steer"), assistant("msg_a1"), assistant("msg_a1b")]
    expect(removedAnchors(steered, "msg_a1b")).toEqual([{ from: "msg_a1b", sourceTurnId: "msg_steer" }])
  })

  test("a cut after a failed call keeps a later answered turn as a fallback for a disconnected reply", () => {
    expect(
      removedAnchors(
        [user("msg_u2"), assistant("msg_a2", "error"), user("msg_u3"), assistant("msg_a3", "stop")],
        "msg_u2",
      ),
    ).toEqual([
      { from: "msg_u2" },
      { from: "msg_a2", sourceTurnId: "msg_u2" },
      { from: "msg_u3" },
      { from: "msg_a3", sourceTurnId: "msg_u3" },
    ])
  })

  test("failed attempts cannot exhaust every fallback slot before a later answered turn", () => {
    const anchors = removedAnchors(
      [
        user("msg_keep"),
        ...Array.from({ length: 9 }, (_, index) =>
          assistant(`msg_failed_${index}`, index % 2 === 0 ? "error" : "stop", jolli, index % 2 === 1),
        ),
        user("msg_success"),
        assistant("msg_answer"),
      ],
      "msg_keep",
    )
    expect(anchors).toHaveLength(8)
    expect(names(anchors).slice(-2)).toEqual(["msg_success", "msg_answer"])
  })

  test("a marker keeps only anchors that fit a request and refuses an unsafe revision", () => {
    const oversized = { from: `msg_${"%C3%A9".repeat(1100)}` }
    expect(revertMarker("evt_1", [oversized, { from: "msg_later" }])).toEqual({
      revision: "evt_1",
      anchors: [{ from: "msg_later" }],
    })
    expect(revertMarker("evt_1", [oversized])).toBeUndefined()
    expect(revertMarker("evt 1", [{ from: "msg_u1" }])).toBeUndefined()
    expect(revertMarker("evt_1", [])).toBeUndefined()
  })
})

describe("undo requests and acknowledgements", () => {
  const queue: ReadonlyArray<RevertMarker> = [
    { revision: "evt_first", anchors: [{ from: "msg_u2" }, { from: "msg_a2", sourceTurnId: "msg_u2" }] },
    { revision: "evt_second", anchors: [{ from: "msg_a1", sourceTurnId: "msg_u1" }] },
  ]

  test("sends the queue with the legacy single cut only when its first anchor is printable ASCII", () => {
    const batch = revertBatch(queue)
    if (!batch) throw new Error("Expected a batch")
    expect(revertHeaders(batch)).toEqual({
      [JOLLI_REVERT_QUEUE_HEADER]: encodeURIComponent(JSON.stringify(queue)),
      [JOLLI_REVERTED_FROM_HEADER]: "msg_u2",
    })
    const tool = revertBatch([{ revision: "evt_tool", anchors: [{ from: "msg_a1:call_2", toolIndex: 1 }] }])
    expect(revertHeaders(tool)).toMatchObject({
      [JOLLI_REVERTED_FROM_HEADER]: "msg_a1:call_2",
      [JOLLI_REVERT_TOOL_INDEX_HEADER]: "1",
    })
    const unicode = revertHeaders(revertBatch([{ revision: "evt_u", anchors: [{ from: "msg_é", toolIndex: 0 }] }]))
    expect(unicode[JOLLI_REVERT_QUEUE_HEADER]).toBeDefined()
    expect(unicode[JOLLI_REVERTED_FROM_HEADER]).toBeUndefined()
    expect(unicode[JOLLI_REVERT_TOOL_INDEX_HEADER]).toBeUndefined()
    expect(revertHeaders(undefined)).toEqual({})
    expect(revertBatch([])).toBeUndefined()
  })

  test("accepts only revisions this request carried, so a cut committed while it ran stays queued", () => {
    const sent = revertBatch(queue.slice(0, 1))
    if (!sent) throw new Error("Expected a batch")
    const settled = settledRevisions(
      sent,
      results([
        { revision: "evt_first", status: "applied" },
        { revision: "evt_second", status: "applied" },
      ]),
      true,
    )
    expect([...settled]).toEqual(["evt_first"])
  })

  test("clears a terminal missing result and settles only the first marker for a legacy acknowledgement", () => {
    const sent = revertBatch(queue)
    if (!sent) throw new Error("Expected a batch")
    expect([...settledRevisions(sent, results([{ revision: "evt_second", status: "missing" }]), true)]).toEqual([
      "evt_second",
    ])
    expect([...settledRevisions(sent, { [JOLLI_REVERT_APPLIED_HEADER]: "1" }, true)]).toEqual(["evt_first"])
    expect([...settledRevisions(sent, { [JOLLI_REVERT_APPLIED_HEADER]: "1" }, false)]).toEqual([])
    // A result header wins over the legacy one, even when it settles nothing.
    expect([...settledRevisions(sent, { ...results([]), [JOLLI_REVERT_APPLIED_HEADER]: "1" }, true)]).toEqual([])
  })

  test("an absent, oversized, malformed or unknown result leaves every position queued", () => {
    const sent = revertBatch(queue)
    if (!sent) throw new Error("Expected a batch")
    expect(settledRevisions(sent, {}, true).size).toBe(0)
    expect(settledRevisions(sent, { [JOLLI_REVERT_RESULTS_HEADER]: "%E0%A4%A" }, true).size).toBe(0)
    expect(settledRevisions(sent, { [JOLLI_REVERT_RESULTS_HEADER]: "x".repeat(6145) }, true).size).toBe(0)
    expect(settledRevisions(sent, results([{ revision: "evt_first", status: "pending" }]), true).size).toBe(0)
  })

  test("caps the encoded batch while leaving every unsent marker queued", () => {
    const many = Array.from({ length: 10 }, (_, index) => ({
      revision: `revision-${index}`,
      anchors: [{ from: `msg_${index}` }],
    }))
    expect(revertBatch(many)?.markers).toEqual(many.slice(0, 8))

    const long = many.map((marker) => ({
      ...marker,
      anchors: Array.from({ length: 8 }, (_, index) => ({ from: `msg_${index}:${"%C3%A9".repeat(40)}` })),
    }))
    const large = revertBatch(long)
    expect(large?.value.length).toBeLessThanOrEqual(6144)
    expect(large?.markers).toEqual(long.slice(0, 1))
  })
})
