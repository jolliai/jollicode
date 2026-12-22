import { describe, expect } from "bun:test"
import { $ } from "bun"
import { Effect } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import fs from "fs/promises"
import path from "path"
import { cliIt } from "../lib/cli-process"
import { pollWithTimeout } from "../lib/effect"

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
  return { root, env: { OPENCODE_DISABLE_PROJECT_CONFIG: "false", OPENCODE_DB: path.join(home, "trust.db") } }
})

const restricted = { ".jollicode/plugin/a.ts": "export default async () => ({})\n" }
const notices = (stderr: string) => stderr.split("\n").filter((line) => line.includes("jollicode trust"))

describe("restricted project notice", () => {
  cliIt.live(
    "run says once on stderr that the project is restricted, and nothing once it is trusted",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const { root, env } = yield* setup(home, restricted)
        yield* llm.text("one")
        const first = yield* opencode.run("hi", { env, extraArgs: ["--dir", root] })
        opencode.expectExit(first, 0)
        expect(notices(first.stderr)).toHaveLength(1)
        expect(first.stdout).not.toContain("jollicode trust")

        opencode.expectExit(yield* opencode.spawn(["trust", "--yes", root], { env }), 0)
        yield* llm.text("two")
        const second = yield* opencode.run("hi", { env, extraArgs: ["--dir", root] })
        opencode.expectExit(second, 0)
        expect(notices(second.stderr)).toEqual([])
      }),
    90_000,
  )

  cliIt.live(
    "serve says it for each restricted project that a client opens",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const { root, env } = yield* setup(home, restricted)
        const server = yield* opencode.serve({ env })
        const client = yield* HttpClient.HttpClient
        const open = client
          .execute(
            HttpClientRequest.get(`${server.url}/config/providers`).pipe(
              HttpClientRequest.setHeader("x-jollicode-directory", root),
            ),
          )
          .pipe(Effect.flatMap((response) => response.text))
        expect(notices(server.stderr())).toEqual([])
        yield* open
        yield* open
        yield* pollWithTimeout(
          Effect.sync(() => notices(server.stderr())[0]),
          "no notice on stderr",
        )
        expect(notices(server.stderr())).toHaveLength(1)
        expect(notices(server.stderr())[0]).toContain("project")
      }),
    60_000,
  )

  cliIt.live(
    "acp says it on stderr and keeps stdout for the protocol",
    ({ home, opencode }) =>
      Effect.gen(function* () {
        const { root, env } = yield* setup(home, restricted)
        const acp = yield* opencode.acp({ env, cwd: root })
        yield* acp.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })
        expect(yield* acp.receive).toMatchObject({ id: 1 })
        yield* pollWithTimeout(
          Effect.sync(() => notices(acp.stderr())[0]),
          "no notice on stderr",
        )
        expect(notices(acp.stderr())).toHaveLength(1)
      }),
    60_000,
  )
})
