// Subprocess integration tests for `opencode serve`. Spawns the real CLI in
// headless mode and exercises it over HTTP — this is the only test tier that
// catches bugs spanning argv → server boot → routing → instance loading.
//
// `serve` is long-lived: the harness returns a handle (url/port/kill/exited)
// and kills the process when the test scope closes. The OS-assigned port is
// parsed off the "listening on http://..." line.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { cliIt } from "../../lib/cli-process"

describe("opencode serve (subprocess)", () => {
  cliIt.live(
    "managed CLI bootstrap skips external plugins even when PURE is disabled in the environment",
    ({ opencode, home }) =>
      Effect.gen(function* () {
        const plugin = path.join(home, "bootstrap-fixture.mjs")
        const sentinel = path.join(home, "plugin-loaded")
        yield* Effect.promise(() =>
          Bun.write(
            plugin,
            `
          await Bun.write(${JSON.stringify(sentinel)}, "loaded")
          export default async () => ({})
        `,
          ),
        )
        const client = yield* HttpClient.HttpClient
        for (const managed of [true, false]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* opencode.serve({
                env: {
                  JOLLICODE_CONFIG_CONTENT: JSON.stringify({ plugin: [pathToFileURL(plugin).href] }),
                  JOLLICODE_PURE: "0",
                  OPENCODE_PURE: "0",
                  JOLLICODE_MANAGED_CLI: managed ? "1" : "0",
                },
              })
              const response = yield* client.get(`${server.url}/config/providers`)
              expect(response.status).toBe(200)
              yield* response.json
              expect(yield* Effect.promise(() => Bun.file(sentinel).exists())).toBe(!managed)
            }),
          )
        }
      }),
    60_000,
  )

  // File search opens the instance and the core location, which each have a plugin loader. Only the core one calls a
  // plugin's `setup`, so `ready` proves the request reaches it. The harness turns project config off for both, so it is
  // turned on again here.
  cliIt.live(
    "project plugins stay out of file search without trust or project config, and in managed and pure mode",
    ({ opencode, home }) =>
      Effect.gen(function* () {
        // Not `home` itself: ~/.jollicode is the user's own config, not a project's.
        const project = path.join(home, "project")
        const imported = path.join(home, "plugin-imported")
        const ready = path.join(home, "plugin-ready")
        yield* Effect.promise(() =>
          Bun.write(
            path.join(project, ".jollicode/plugin/marker.ts"),
            `await Bun.write(${JSON.stringify(imported)}, "loaded")
export default { id: "marker", setup: async () => void (await Bun.write(${JSON.stringify(ready)}, "ready")) }
`,
          ),
        )
        const env = {
          OPENCODE_DB: path.join(home, "trust.db"),
          OPENCODE_DISABLE_PROJECT_CONFIG: "false",
        }
        opencode.expectExit(yield* opencode.spawn(["trust", "--yes", project], { env }), 0)
        const client = yield* HttpClient.HttpClient
        const exists = (file: string) => Effect.promise(() => Bun.file(file).exists())
        for (const mode of [
          { managed: "0", pure: "0", disabled: "0", trusted: true },
          { managed: "1", pure: "0", disabled: "0", trusted: true },
          { managed: "0", pure: "1", disabled: "0", trusted: true },
          { managed: "0", pure: "0", disabled: "1", trusted: true },
          { managed: "0", pure: "0", disabled: "0", trusted: false },
        ]) {
          if (!mode.trusted) opencode.expectExit(yield* opencode.spawn(["trust", "--revoke", project], { env }), 0)
          yield* Effect.promise(() => Promise.all([imported, ready].map((file) => fs.rm(file, { force: true }))))
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* opencode.serve({
                env: {
                  ...env,
                  JOLLICODE_MANAGED_CLI: mode.managed,
                  JOLLICODE_PURE: mode.pure,
                  OPENCODE_PURE: mode.pure,
                  JOLLICODE_DISABLE_PROJECT_CONFIG: mode.disabled,
                },
              })
              const response = yield* client.get(
                `${server.url}/find/file?directory=${encodeURIComponent(project)}&query=marker`,
              )
              expect(response.status).toBe(200)
              // The loader runs in the background. The first mode proves this request reaches it.
              if (mode.trusted && [mode.managed, mode.pure, mode.disabled].every((value) => value === "0")) {
                for (let attempt = 0; attempt < 100 && !(yield* exists(ready)); attempt++)
                  yield* Effect.sleep("100 millis")
                expect(yield* exists(ready)).toBe(true)
                return
              }
              yield* Effect.sleep("2 seconds")
              expect(yield* exists(imported)).toBe(false)
            }),
          )
        }
      }),
    60_000,
  )

  // Windows cannot start the shell script that stands in for the project's program.
  if (process.platform !== "win32")
    cliIt.live(
      "a new terminal does not run the project's shell in managed mode",
      ({ opencode, home }) =>
        Effect.gen(function* () {
          const project = path.join(home, "project")
          const shell = path.join(project, "shell.sh")
          const marker = path.join(home, "shell-ran")
          yield* Effect.promise(async () => {
            await Bun.write(shell, `#!/bin/sh\necho ran > "${marker}"\n`)
            await fs.chmod(shell, 0o755)
            await Bun.write(path.join(project, "jollicode.json"), JSON.stringify({ shell }))
          })
          const client = yield* HttpClient.HttpClient
          const server = yield* opencode.serve({
            env: { JOLLICODE_MANAGED_CLI: "1", JOLLICODE_DISABLE_PROJECT_CONFIG: "0" },
          })
          const response = yield* client.execute(
            HttpClientRequest.post(`${server.url}/pty?directory=${encodeURIComponent(project)}`).pipe(
              HttpClientRequest.bodyJsonUnsafe({}),
            ),
          )

          expect(response.status).toBe(200)
          expect(yield* response.json).not.toHaveProperty("command", shell)
          yield* Effect.sleep("1 second")
          expect(yield* Effect.promise(() => Bun.file(marker).exists())).toBe(false)
        }),
      60_000,
    )

  // Smoke test: server starts, binds a port, and /global/health responds.
  // If this fails, all other serve tests likely will too — debug here first.
  cliIt.live(
    "starts, binds a port, and serves /global/health",
    ({ opencode }) =>
      Effect.gen(function* () {
        const server = yield* opencode.serve()
        expect(server.port).toBeGreaterThan(0)
        expect(server.url).toMatch(/^http:\/\//)

        const client = yield* HttpClient.HttpClient
        const res = yield* client.get(`${server.url}/global/health`)
        expect(res.status).toBe(200)
        // GlobalHealth schema is { success: true, ... } | { success: false, error }.
        // We don't lock in further shape here — any 200 with parseable JSON is
        // enough proof the routing + auth-bypass + instance loading is alive.
        const body = yield* res.json
        expect(body).toBeDefined()
      }),
    60_000,
  )

  // The scope-close finalizer must actually terminate the child. Without this
  // test a regression in the kill path (e.g. a future refactor that forgets
  // to wire the finalizer) would leak processes on every test run.
  cliIt.live(
    "kills the subprocess on scope close",
    ({ opencode }) =>
      Effect.gen(function* () {
        // Inner scope so we can observe `.exited` resolving after it closes.
        const exitedPromise = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* opencode.serve()
            // Capture the Promise, not the resolved value — scope closes after
            // this gen returns, at which point the finalizer kills the child.
            return server.exited
          }),
        )
        // After scope close: finalizer fired, process must have exited.
        const code = yield* Effect.promise(() => exitedPromise)
        // Bun reports the exit code; SIGTERM-killed processes return non-null
        // (typically 143 on POSIX). We just require resolution within a sane
        // window — anything else means the kill didn't take.
        expect(typeof code === "number" || code === null).toBe(true)
      }),
    60_000,
  )
})
