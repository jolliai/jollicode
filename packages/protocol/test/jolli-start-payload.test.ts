import { expect, test } from "bun:test"
import { OpenApi } from "effect/http-api"
import { ClientApi } from "../src/client.js"

// Jolli.StartPayload repeats the native session.create fields it accepts; the Schema package cannot import the
// Protocol payload to pick them, so this keeps the copy from drifting.
test("Jolli session.start accepts only native session.create fields besides its course binding", () => {
  const spec = OpenApi.fromApi(ClientApi)
  const body = (path: string) => {
    const schema = spec.paths[path]?.post?.requestBody?.content["application/json"]?.schema
    const ref = schema && "$ref" in schema ? String(schema.$ref) : undefined
    const resolved = ref ? spec.components.schemas[ref.split("/").at(-1) ?? ""] : schema
    return (resolved as { properties: Record<string, unknown> }).properties
  }
  const native = body("/api/session")
  const { courseId, assistantId, ...shared } = body("/api/experimental/jolli/session")
  expect(courseId).toBeDefined()
  expect(assistantId).toBeDefined()
  expect(Object.keys(shared).length).toBeGreaterThan(0)
  Object.entries(shared).forEach(([key, schema]) => {
    expect(native[key]).toBeDefined()
    expect({ key, shape: shape(schema) }).toEqual({ key, shape: shape(native[key]) })
  })
})

// Compare the value type only: descriptions differ, and an optional field may or may not also admit null.
function shape(schema: unknown): unknown {
  const { description: _, ...rest } = schema as { description?: string; anyOf?: unknown[] }
  const members = rest.anyOf?.filter((member) => (member as { type?: string }).type !== "null")
  return members?.length === 1 ? shape(members[0]) : rest
}
