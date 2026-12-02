import { expect, test } from "bun:test"
import { compile } from "@opencode/jolli/egress-rules"
import { persistedSecretScan } from "@opencode/jolli/source-candidates"
import schema1 from "../../../src/plugin/jolli/egress-rules/schema-1.json"

const rules = compile(schema1)

test("a persisted JSON tool result retains raw and unescaped secret candidates", () => {
  const content = JSON.stringify({ body: 'GITHUB_TOKEN="Zyx9876WvuTsr5432"' })
  const scan = persistedSecretScan(content, rules, [])
  expect(scan.values.has("Zyx9876WvuTsr5432")).toBe(true)
  expect(scan.incomplete).toBe(false)
})

test("a student's own value stays excluded when a parent's JSON result is unwrapped", () => {
  const value = "Zyx9876WvuTsr5432"
  const scan = persistedSecretScan(JSON.stringify({ body: `GITHUB_TOKEN="${value}"` }), rules, [value])
  expect(scan.values.has(value)).toBe(false)
})

test("candidate overflow in a persisted result remains incomplete after raw and JSON scans merge", () => {
  const scan = persistedSecretScan(
    JSON.stringify({ body: "TOKEN=Marker1001 TOKEN=Marker2002" }),
    { ...rules, maxValuesPerResult: 1 },
    [],
  )
  expect(scan.incomplete).toBe(true)
})
