import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../../fixture/tmpdir.js"

test("invalid bundled egress rules leave the store unavailable", async () => {
  await using directory = await tmpdir()
  // The bundled table compiles at import. Load the invalid fixture in a child with its own module registry.
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import assert from "node:assert/strict"
        import { readFileSync } from "node:fs"
        import { Effect } from "effect"
        import { FetchHttpClient } from "effect/http"

        Bun.plugin({
          name: "invalid bundled egress rules",
          setup(build) {
            build.onLoad({ filter: /schema-1\\.json$/ }, ({ path }) => {
              const rules = JSON.parse(readFileSync(path, "utf8"))
              rules.assignment.flags = ""
              return { contents: "export default " + JSON.stringify(rules), loader: "js" }
            })
          },
        })

        const { JolliCatalog } = await import("./src/plugin/jolli/cache.ts")
        const { JolliEgressRuleStore } = await import("./src/plugin/jolli/egress-rule-store.ts")
        assert.equal(JolliEgressRuleStore.ready, false)
        const dir = process.argv[1]
        await Effect.runPromise(Effect.gen(function* () {
          const cache = yield* JolliCatalog.make({ directory: dir, lockDirectory: dir })
          const store = yield* JolliEgressRuleStore.make({
            cache,
            request: () => {
              assert.fail("Invalid rules should not look up credentials")
            },
          })
          assert.equal(yield* store.current(undefined), undefined)
          assert.equal(yield* store.prepare(undefined), undefined)
          assert.equal(yield* store.ensure(undefined, "fixture", "1 second"), "unavailable")
          assert.equal(yield* JolliEgressRuleStore.verifyBundledVectors(), false)
        }).pipe(Effect.provide(FetchHttpClient.layer), Effect.scoped))
      `,
      directory.path,
    ],
    {
      cwd: path.resolve(import.meta.dir, "../../.."),
      stderr: "pipe",
      signal: AbortSignal.timeout(15_000),
    },
  )
  const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
  expect(exitCode, stderr).toBe(0)
})
