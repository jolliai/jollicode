import { expect, test } from "bun:test"
import { OpenApi } from "effect/http-api"
import { ClientApi, effectOmitEndpoints } from "../src/client.js"

test("publishes all Jolli routes with an explicit feature-disabled error", () => {
  const spec = OpenApi.fromApi(ClientApi)
  const operations = Object.entries(spec.paths)
    .filter(([path]) => path.startsWith("/api/experimental/jolli/"))
    .flatMap(([, item]) =>
      [item.get, item.post, item.patch, item.put, item.delete].filter((value) => value !== undefined),
    )
  expect(operations).toHaveLength(35)
  for (const operation of operations) {
    expect(operation.operationId).toStartWith("experimental.jolli.")
    expect(operation.description).toContain("Experimental: may change without compatibility guarantees.")
    expect(operation.responses["403"]).toBeDefined()
  }
  expect(spec.paths["/api/experimental/jolli/course"].get?.parameters).toContainEqual({
    name: "fresh",
    in: "query",
    schema: { type: "string", enum: ["true", "false"] },
    required: false,
  })
})

test("keeps raw Jolli endpoints out of the Effect client", () => {
  for (const endpoint of [
    "groupChat.attachment.upload",
    "groupChat.attachment.download",
    "groupChat.voice.transcribe",
    "groupChat.voice.poll",
    "groupChat.voice.readAloud",
    "groupChat.voice.release",
  ] as const) {
    expect(ClientApi.groups["server.jolli"].endpoints[endpoint]).toBeDefined()
    expect(effectOmitEndpoints.has(endpoint)).toBe(true)
  }
})
