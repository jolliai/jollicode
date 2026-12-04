import { expect, test } from "bun:test"
import { crashReport } from "../../src/component/error-component"

test("the crash report carries the version, system, error and the whole stack, and no upstream link", () => {
  const stack = Array.from({ length: 400 }, (_, index) => `    at frame${index} (file.ts:${index})`).join("\n")
  const report = crashReport("boom", `Error: boom\n${stack}`, "1.2.3")
  expect(report.split("\n")[0]).toBe("jollicode 1.2.3")
  expect(report).toContain("OS: ")
  expect(report).toContain("Terminal: ")
  expect(report).toContain("Error: boom")
  expect(report).toContain("at frame399 (file.ts:399)")
  expect(report).not.toContain("github.com")
})
