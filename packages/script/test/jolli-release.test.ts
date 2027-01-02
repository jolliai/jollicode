import { expect, test } from "bun:test"
import { verifySource } from "../src/jolli-npm"
import { plan } from "../src/jolli-release"

const log = "## 0.1.0\n\nNew notes\n\n## 0.0.9\n\nOld notes"
const cli = { id: 1, tag_name: "cli-v0.1.0", draft: true, target_commitish: "abc" }
const desktop = { id: 2, tag_name: "desktop-v0.1.0", draft: true }

test("each product reuses only its own draft and refreshes its notes", () => {
  expect(plan("cli", log, [desktop, cli], "abc")).toEqual({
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

test.each(["old", undefined])("rejects a CLI draft or package with source %s", (source) => {
  expect(() => plan("cli", log, [{ ...cli, target_commitish: source }], "abc")).toThrow("unknown commit")
  const pkg = { name: "pkg", version: "0.1.0", jolliSourceCommit: source }
  expect(() => verifySource(pkg, pkg.name, pkg.version, "abc")).toThrow("unknown commit")
})

test("a retry may skip only the exact package built from this commit", () => {
  const pkg = { name: "pkg", version: "0.1.0", jolliSourceCommit: "abc" }
  expect(() => verifySource(pkg, pkg.name, pkg.version, "abc")).not.toThrow()
  expect(() => verifySource(pkg, "another", pkg.version, "abc")).toThrow()
  expect(() => verifySource(pkg, pkg.name, "0.2.0", "abc")).toThrow()
  const published = { ...pkg, dist: { integrity: "sha512-original" } }
  expect(() => verifySource(published, pkg.name, pkg.version, "abc", "sha512-original")).not.toThrow()
  expect(() => verifySource(published, pkg.name, pkg.version, "abc", "sha512-resigned")).toThrow("Different package")
  expect(() => verifySource(pkg, pkg.name, pkg.version, "abc", "sha512-original")).toThrow("Different package")
})
