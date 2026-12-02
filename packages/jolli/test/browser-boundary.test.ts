import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkLocalImports, scanBrowserRules } from "../../../script/check-jolli-browser.js"

test.each(["ts", "mts", "cts", "tsx", "js", "jsx", "mjs", "cjs"])(
  "checks relative imports in .%s source",
  async (extension) => {
    const directory = await mkdtemp(join(tmpdir(), "jolli-browser-boundary-"))
    try {
      const sourceRoot = join(directory, "src")
      const file = join(sourceRoot, "nested", `entry.${extension}`)
      await Bun.write(join(sourceRoot, "local.ts"), "export type Entry = string")
      await Bun.write(file, 'import "../local.js"')
      await expect(checkLocalImports(sourceRoot)).resolves.toBeUndefined()

      for (const statement of [
        'export { entry } from "./subdir/../../../outside.js"',
        'const pending = import(/* generated */ "../../outside.js")',
        ...(extension.includes("ts")
          ? ['import type { Entry } from "../../outside.js"', 'type Entry = typeof import("../../outside.js")']
          : []),
      ]) {
        await Bun.write(file, statement)
        await expect(checkLocalImports(sourceRoot)).rejects.toThrow("resolves outside packages/jolli/src")
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

test("checks TSX and JSX source with the production browser rules", async () => {
  const directory = await mkdtemp(join(tmpdir(), "jolli-browser-rules-"))
  try {
    await Bun.write(join(directory, "valid.tsx"), "export const label = <span>{globalThis.location.href}</span>")
    await Bun.write(join(directory, "host-global.tsx"), "export const label = <span>{globalThis.process}</span>")
    await Bun.write(
      join(directory, "host-import.jsx"),
      'import { helper } from "fixture-host-package"\nexport const label = <span>{helper.name}</span>',
    )

    const scan = await scanBrowserRules(directory)
    const diagnostics = scan.stdout.toString()
    expect(diagnostics).toMatch(/error\[jolli-browser-globals-jsx\][^\n]*\n[^\n]*host-global\.tsx:/)
    expect(diagnostics).toMatch(/error\[jolli-browser-imports-jsx\][^\n]*\n[^\n]*host-import\.jsx:/)
    expect(diagnostics).not.toContain("valid.tsx")
    expect(scan.exitCode).toBe(1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
