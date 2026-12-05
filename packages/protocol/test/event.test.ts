import { expect, test } from "bun:test"
import { Event } from "@opencode/schema/event"
import { EventManifest } from "@opencode/schema/event-manifest"
import { JolliGroupChatEvent } from "@opencode/schema/jolli-group-chat-event"
import { Schema } from "effect"
import { isOpenCodeEvent, OpenCodeEvent, type OpenCodeEventEncoded } from "../src/groups/event.js"

type JsonShape<Value> = Value extends string | number | boolean | null
  ? Value
  : Value extends undefined
    ? never
    : Value extends ReadonlyArray<infer Item>
      ? ReadonlyArray<JsonShape<Item>>
      : Value extends object
        ? {
            readonly [Key in keyof Value as undefined extends Value[Key] ? never : Key]: JsonShape<Value[Key]>
          } & {
            readonly [Key in keyof Value as undefined extends Value[Key] ? Key : never]?: JsonShape<
              Exclude<Value[Key], undefined>
            >
          }
        : Value

// JSON.stringify omits undefined object properties, so normalize them before
// requiring every runtime event shape to fit its encoded wire contract.
const wireReady: [JsonShape<OpenCodeEvent>] extends [JsonShape<OpenCodeEventEncoded>] ? true : false = true

test("classifies public events by type", () => {
  expect(isOpenCodeEvent({ type: "server.connected" })).toBe(true)
  expect(isOpenCodeEvent({ type: "mcp.status.changed" })).toBe(true)
  expect(isOpenCodeEvent({ type: "mcp.resources.changed" })).toBe(true)
  expect(isOpenCodeEvent({ type: "mcp.tools.changed" })).toBe(false)
  expect(isOpenCodeEvent({ type: "acme.updated" })).toBe(false)
  expect(isOpenCodeEvent({ type: "jolli.groupChat.answer" })).toBe(false)
  expect(isOpenCodeEvent({ type: "jolli.groupChat.unknown" })).toBe(false)
})

test("decodes canonical Jolli feed events without putting them on the Bus manifest", () => {
  const event = JolliGroupChatEvent.Event.Answer.make({
    id: Event.ID.create(),
    created: 1,
    type: "jolli.groupChat.answer",
    data: { chatID: "tenant:org:chat", type: "text", content: "Hello" },
  })
  expect(Schema.decodeUnknownSync(OpenCodeEvent)(Schema.encodeSync(JolliGroupChatEvent.Event.Answer)(event))).toEqual(
    event,
  )
  expect(EventManifest.Server.has("jolli.groupChat.answer")).toBe(false)
})

test("keeps public event runtime values within the encoded contract", () => {
  expect(wireReady).toBe(true)
})
