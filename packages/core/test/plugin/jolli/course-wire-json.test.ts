import { expect, test } from "bun:test"
import { courseWireJson } from "../../../src/plugin/jolli/course-wire-json.js"

const data = "Z".repeat(256 * 1024)

test("elides only media at actual wire positions while preserving nearby quoted text and lookalike keys", () => {
  const text = `Student says "inlineData":{"data":"${data}"} \\ 🧪`
  const body = {
    contents: [{ role: "user", parts: [{ text }, { inlineData: { mimeType: "image/png", data } }] }],
    "contents[].parts[].inlineData.data": data,
    nested: { contents: [{ parts: [{ inlineData: { data } }] }] },
  }
  // Passing a subview must neither copy nor accidentally decode the rest of the backing buffer.
  const bytes = Buffer.from("x" + JSON.stringify(body) + "x").subarray(1, -1)
  const projected = courseWireJson("google", bytes)
  expect(projected?.contents).toEqual([
    { role: "user", parts: [{ text }, { inlineData: { mimeType: "image/png", data: "" } }] },
  ])
  expect(projected?.["contents[].parts[].inlineData.data"]).toBe(data)
  expect(projected?.nested).toEqual(body.nested)
  expect(bytes.includes(Buffer.from(data))).toBe(true)
})

test("preserves tool-result text even when it contains a full inline URL", () => {
  const text = `data:image/png;base64,${data}`
  const body = {
    model: "fixture",
    input: [
      { role: "user", content: [{ type: "input_image", image_url: text }] },
      { type: "function_call_output", call_id: "tool", output: text },
    ],
  }
  expect(courseWireJson("openai", Buffer.from(JSON.stringify(body)))?.input).toEqual([
    { role: "user", content: [{ type: "input_image", image_url: "" }] },
    body.input[1],
  ])
})

test("never hides invalid JSON inside a media slot or discards its unrecognized string form", () => {
  const body = `{"messages":[{"content":[{"image_url":{"url":"data:image/png;base64,${data}\\q"}}]}]}`
  expect(courseWireJson("openai-compatible", Buffer.from(body))).toBeUndefined()

  const url = `https://example.test/${data}`
  const unknown = { messages: [{ content: [{ image_url: { url } }] }] }
  expect(courseWireJson("openai-compatible", Buffer.from(JSON.stringify(unknown)))).toEqual(unknown)
})
