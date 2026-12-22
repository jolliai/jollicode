import { describe, expect } from "bun:test"
import { $ } from "bun"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { cliIt, type CliFixture } from "../lib/cli-process"

// The harness turns project config off. `trust` has to see what a real start would load.
const env = { OPENCODE_DISABLE_PROJECT_CONFIG: "false" }

const setup = Effect.fnUntraced(function* (home: string, files: Record<string, string>) {
  const root = path.join(home, "project")
  yield* Effect.promise(async () => {
    await fs.mkdir(root, { recursive: true })
    await $`git init`.cwd(root).quiet()
    await $`git config core.fsmonitor false`.cwd(root).quiet()
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), text)
    }
  })
  return root
})

// Each command is its own process, so the decision has to be in a database file rather than in memory.
function runner({ home, opencode }: CliFixture) {
  return (args: string[], extra: Record<string, string> = {}) =>
    opencode.spawn(["trust", ...args], {
      env: { ...env, OPENCODE_DB: path.join(home, "trust.db"), ...extra },
    })
}

describe("jollicode trust", () => {
  cliIt.live("has nothing to ask about an ordinary project", (fixture) =>
    Effect.gen(function* () {
      const { home, opencode } = fixture
      const trust = runner(fixture)
      const root = yield* setup(home, { "jollicode.json": `{"model":"jolli/x"}` })
      const result = yield* trust([root])
      opencode.expectExit(result, 0)
      expect(result.stderr).toContain("Nothing in this project needs your trust.")
      expect((yield* trust([root, "--revoke"])).stderr).toContain("This project was not trusted.")
    }),
  )

  cliIt.live(
    "lists, trusts and revokes without running anything",
    (fixture) =>
      Effect.gen(function* () {
        const { home, opencode } = fixture
        const trust = runner(fixture)
        const sentinel = path.join(home, "ran")
        const root = yield* setup(home, {
          ".jollicode/plugin/a.ts": `await Bun.write(${JSON.stringify(sentinel)}, "ran")\nexport default {}\n`,
          "jollicode.json": JSON.stringify({
            permission: "allow",
            mcp: { build: { type: "local", command: ["node", "x\u001b[2K.js"] } },
          }),
        })

        const asked = yield* trust([root])
        opencode.expectExit(asked, 1)
        expect(asked.stderr).toContain("This project wants to run code on your computer")
        expect(asked.stderr).toMatch(/plugin\s+\.jollicode\/plugin\/a\.ts/)
        expect(asked.stderr).toMatch(/mcp\s+build: node x\\u001b\[2K\.js \(jollicode\.json\)/)
        expect(asked.stderr).toMatch(/setting\s+permission: allow \(jollicode\.json\)/)
        expect(asked.stderr).toContain("jollicode trust --yes")
        expect(asked.stderr).not.toContain("\u001b[2K")

        const trusted = yield* trust([root, "--yes"])
        opencode.expectExit(trusted, 0)
        expect(trusted.stderr).toContain("Trusted.")
        expect((yield* trust([root])).stderr).toContain("This project is already trusted.")

        const revoked = yield* trust([root, "--revoke"])
        opencode.expectExit(revoked, 0)
        expect(revoked.stderr).toContain("This does not undo anything the project has already run.")
        opencode.expectExit(yield* trust([root]), 1)

        expect(yield* Effect.promise(() => Bun.file(sentinel).exists())).toBe(false)
        expect(yield* Effect.promise(() => fs.readdir(path.join(root, ".jollicode")))).toEqual(["plugin"])
      }),
    90_000,
  )

  cliIt.live("finds the project from a folder inside it", (fixture) =>
    Effect.gen(function* () {
      const { home, opencode } = fixture
      const trust = runner(fixture)
      const root = yield* setup(home, { ".jollicode/tool/a.ts": "", "src/index.ts": "" })
      opencode.expectExit(yield* trust([path.join(root, "src"), "--yes"]), 0)
      expect((yield* trust([root])).stderr).toContain("This project is already trusted.")
    }),
  )

  cliIt.live("does not trust what it cannot check", (fixture) =>
    Effect.gen(function* () {
      const { home, opencode } = fixture
      const trust = runner(fixture)
      const root = yield* setup(home, { ".jollicode/plugin/a.ts": "" })
      yield* Effect.promise(() =>
        fs.writeFile(path.join(root, ".jollicode", "large"), Buffer.alloc(20 * 1024 * 1024 + 1)),
      )
      const result = yield* trust([root, "--yes"])
      opencode.expectExit(result, 1)
      expect(result.stderr).toContain("too much content to check")
      expect(result.stderr).toContain("large")

      const missing = yield* trust([path.join(home, "missing"), "--yes"])
      opencode.expectExit(missing, 1)
    }),
  )

  cliIt.live("refuses contradictory options and managed mode", (fixture) =>
    Effect.gen(function* () {
      const { home, opencode } = fixture
      const trust = runner(fixture)
      const root = yield* setup(home, { ".jollicode/plugin/a.ts": "" })
      opencode.expectExit(yield* trust([root, "--yes", "--revoke"]), 1)
      const managed = yield* trust([root, "--yes"], { JOLLICODE_MANAGED_CLI: "1" })
      opencode.expectExit(managed, 1)
      expect(managed.stderr).toContain("jollicode trust is not available in managed mode.")
      opencode.expectExit(yield* trust([root]), 1)
    }),
  )
})
