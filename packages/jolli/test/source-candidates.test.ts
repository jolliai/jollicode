import { expect, test } from "bun:test"
import { objectStringValues } from "../src/source-candidates.js"

test("a persisted JSON result exposes string values in document order and leaves keys out", () => {
  expect(
    objectStringValues(
      JSON.stringify({
        secretKey: "first",
        nested: ["second", { body: 'GITHUB_TOKEN="Zyx9876WvuTsr5432"' }],
        ignored: 3,
      }),
    ),
  ).toBe('first\nsecond\nGITHUB_TOKEN="Zyx9876WvuTsr5432"')
})
test("only a JSON object is unwrapped and malformed responses stay opaque", () => {
  for (const body of ["plain output", '["array"]', '"string"', '{"broken":', "null"])
    expect(objectStringValues(body)).toBeUndefined()
  expect(objectStringValues("  {} ")).toBe("")
})
test("nested strings stop at the source depth bound", () => {
  const nested = (depth: number) =>
    JSON.stringify(Array.from({ length: depth }).reduce<unknown>((child) => ({ body: child }), "secret"))
  expect(objectStringValues(nested(8))).toBe("secret")
  expect(objectStringValues(nested(9))).toBe("")
})
