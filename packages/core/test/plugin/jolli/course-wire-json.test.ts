import { expect, test } from "bun:test"
import { courseWireJson, courseWireTools } from "../../../src/plugin/jolli/course-wire-json.js"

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

test("reads only actual tool declarations, including provider-specific additions", () => {
  const tool = {
    name: "example",
    description: "TOKEN=Marker1234",
    parameters: { properties: { field: { description: "TOKEN=Marker2345" } }, examples: [{ token: "Marker3456" }] },
  }
  const addition = { type: "tool_addition", tool: { type: "tool_definition", definition: tool } }
  for (const parsed of [
    courseWireTools("openai", {
      input: [{ type: "additional_tools", tools: [{ type: "namespace", name: "course", tools: [tool] }] }],
    }),
    courseWireTools("anthropic", { messages: [{ role: "system", content: [addition] }] }),
    courseWireTools("openai-compatible", { tools: [{ type: "function", function: tool }] }),
    courseWireTools("google", { tools: [{ functionDeclarations: [tool] }] }),
  ]) {
    expect(parsed.incomplete).toBe(false)
    expect(parsed.definitions.flat()).toEqual(
      expect.arrayContaining([JSON.stringify(tool), "TOKEN=Marker1234", "TOKEN=Marker2345"]),
    )
  }
  expect(courseWireTools("anthropic", { messages: [{ role: "user", content: [addition] }] })).toEqual({
    definitions: [],
    incomplete: false,
  })
  expect(courseWireTools("google", { tools: [] })).toEqual({ definitions: [], incomplete: false })
  expect(courseWireTools("openai", {})).toEqual({ definitions: [], incomplete: false })
  const nested = courseWireTools("openai", { tools: [{ type: "namespace", name: "course", tools: [null, tool] }] })
  expect(nested.incomplete).toBe(true)
  expect(nested.definitions.flat()).toContain("TOKEN=Marker1234")
  const partial = courseWireTools("openai-compatible", { tools: [{ function: tool }, {}] })
  expect(partial.incomplete).toBe(true)
  expect(partial.definitions.flat()).toContain("TOKEN=Marker1234")
})
