// Subprocess tests for the "no personal keys" lockdown. They spawn the real, locked product entry
// (`product: true`), so every case here runs with JOLLICODE_LOCKDOWN set.
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { cliIt } from "../lib/cli-process"
import { JOLLI_ONLY_LOGIN_MESSAGE } from "../../src/cli/cmd/providers"
import { RunCourseSession } from "../../src/cli/cmd/run/course-session"

describe("no personal keys (subprocess)", () => {
  describe("auth login", () => {
    cliIt.live(
      "auth login refuses another provider",
      ({ home, opencode }) =>
        Effect.gen(function* () {
          const result = yield* opencode.spawn(["auth", "login", "--provider", "anthropic"], { product: true })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain(JOLLI_ONLY_LOGIN_MESSAGE)

          const stored = yield* Effect.promise(() =>
            fs
              .readFile(path.join(home, ".local/share/jollicode/auth.json"), "utf8")
              .then((text) => JSON.parse(text) as Record<string, unknown>)
              .catch(() => ({}) as Record<string, unknown>),
          )
          expect(stored.anthropic).toBeUndefined()
        }),
      60_000,
    )

    cliIt.live(
      "auth login refuses a well-known URL without fetching it",
      ({ opencode }) =>
        Effect.gen(function* () {
          let hits = 0
          const server = Bun.serve({
            port: 0,
            fetch() {
              hits++
              return Response.json({ auth: { command: ["true"], env: "X" } })
            },
          })
          yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
          const result = yield* opencode.spawn(["auth", "login", `http://127.0.0.1:${server.port}`], { product: true })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain(JOLLI_ONLY_LOGIN_MESSAGE)
          expect(hits).toBe(0)
        }),
      60_000,
    )
  })

  describe("auth login, locked", () => {
    cliIt.live(
      "auth login goes to Jolli without refreshing the models.dev list",
      ({ opencode }) =>
        Effect.gen(function* () {
          let hits = 0
          const server = Bun.serve({
            port: 0,
            fetch() {
              hits++
              return Response.json({})
            },
          })
          yield* Effect.addFinalizer(() => Effect.promise(() => server.stop(true)))
          // An unknown method ends the Jolli login at once, before any browser or prompt.
          const result = yield* opencode.spawn(["auth", "login", "--method", "nope"], {
            product: true,
            env: { OPENCODE_MODELS_URL: `http://127.0.0.1:${server.port}` },
          })
          opencode.expectExit(result, 1)
          expect(hits).toBe(0)
        }),
      60_000,
    )
  })

  describe("run", () => {
    cliIt.live(
      "run refuses a new session without a course before any model request",
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const result = yield* opencode.spawn(["run", "hello"], { product: true })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain(RunCourseSession.NO_COURSE_MESSAGE)
          expect(yield* llm.calls).toBe(0)
        }),
      60_000,
    )

    cliIt.live(
      "run tells a signed-out student to sign in",
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const result = yield* opencode.spawn(["run", "--course", "12", "hello"], { product: true })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain(RunCourseSession.SIGNED_OUT_MESSAGE)
          expect(yield* llm.calls).toBe(0)
        }),
      60_000,
    )

    cliIt.live(
      "--continue passes over a session with no course and says there is none to continue",
      ({ home, llm, opencode }) =>
        Effect.gen(function* () {
          // The test preload keeps the database in memory; both processes need the same file.
          const env = { JOLLICODE_DB: path.join(home, "continue.db") }
          yield* llm.text("ok")
          opencode.expectExit(yield* opencode.run("first", { env }), 0)
          // The unlocked first run also asks for a title, so compare against what it left behind.
          const before = yield* llm.calls

          const result = yield* opencode.spawn(["run", "--continue", "again"], { product: true, env })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain(RunCourseSession.NO_COURSE_SESSION_MESSAGE)
          expect(yield* llm.calls).toBe(before)
        }),
      60_000,
    )

    cliIt.live(
      "run refuses --course with --session",
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const result = yield* opencode.spawn(["run", "--session", "ses_x", "--course", "12", "hi"], {
            product: true,
          })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain("--course and --assistant start a new session")
          expect(yield* llm.calls).toBe(0)
        }),
      60_000,
    )

    cliIt.live(
      "--assistant needs --course",
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const result = yield* opencode.spawn(["run", "--assistant", "7", "hi"], { product: true })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain("--assistant requires --course")
          expect(yield* llm.calls).toBe(0)
        }),
      60_000,
    )

    cliIt.live(
      "the TUI refuses --course without --mini",
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const result = yield* opencode.spawn(["--course", "12"], { product: true })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain("--course requires --mini")
          expect(yield* llm.calls).toBe(0)
        }),
      60_000,
    )

    cliIt.live(
      "plain attach refuses --course without --mini",
      ({ llm, opencode }) =>
        Effect.gen(function* () {
          const result = yield* opencode.spawn(["attach", "http://x", "--course", "12"], { product: true })
          opencode.expectExit(result, 1)
          expect(result.stderr).toContain("--course requires --mini")
          expect(yield* llm.calls).toBe(0)
        }),
      60_000,
    )
  })
})
