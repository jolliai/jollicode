import { expect, test } from "bun:test"
import { plan } from "../src/jolli-release"

const log = "## 0.1.0\n\nNew notes\n\n## 0.0.9\n\nOld notes"
const cli = { id: 1, tag_name: "cli-v0.1.0", draft: true }
const desktop = { id: 2, tag_name: "desktop-v0.1.0", draft: true }

test("each product reuses only its own draft and refreshes its notes", () => {
  expect(plan("cli", log, [desktop, cli])).toEqual({
    version: "0.1.0",
    tag: cli.tag_name,
    draft: 1,
    notes: "New notes",
  })
  expect(plan("desktop", log, [cli, desktop]).draft).toBe(2)
  expect(plan("desktop", log, [{ ...cli, draft: false }]).draft).toBeUndefined()
})

test("rejects duplicate drafts and published versions at or above the proposed version", () => {
  expect(() => plan("cli", log, [cli, { ...cli, id: 3 }])).toThrow("Multiple drafts")
  for (const version of ["0.1.0", "0.10.0"]) {
    expect(() => plan("cli", log, [{ ...cli, draft: false, tag_name: "cli-v" + version }])).toThrow("must be newer")
  }
})
