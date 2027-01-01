import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import path from "node:path"
import { curlProbeEnv, probeCalls, readObservation, watermarks } from "../script/jolli-e2e-probe"
import { runCases, unverified } from "../script/jolli-e2e-target"
import { tmpdir } from "./fixture/tmpdir"

test("E05 replaces an inherited cmd.exe with a shell that runs native curl on Windows", async () => {
  const override = await curlProbeEnv()
  if (process.platform !== "win32") {
    expect(override).toEqual({})
    return
  }
  const { ShellSelect } = await import("../../core/src/shell/select")
  const env = { SHELL: "cmd.exe", ...override }
  expect(["bash", "pwsh"]).toContain(ShellSelect.name(env.SHELL))
  await using root = await tmpdir()
  const child = Bun.spawn([env.SHELL, ...ShellSelect.args(env.SHELL, "curl -q --version", { startup: false })], {
    cwd: root.path,
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(await child.exited).toBe(0)
  expect(await new Response(child.stdout).text()).toMatch(/^curl \d/)
})

test("only a completed follow-up in this session counts after the requested tool result", async () => {
  await using root = await tmpdir()
  using db = new Database(path.join(root.path, "jollicode.db"), { create: true })
  db.run("CREATE TABLE session_message (session_id TEXT, id TEXT, type TEXT, seq INTEGER, data TEXT)")
  db.run("CREATE TABLE session_part (message_id TEXT, type TEXT, ordinal INTEGER, data TEXT)")
  db.run("CREATE TABLE jolli_session_egress (session_id TEXT, seen INTEGER, closed INTEGER)")
  db.run("INSERT INTO jolli_session_egress VALUES ('a', 4, 3)")
  const message = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)")
  const tool = db.prepare("INSERT INTO session_part VALUES (?, 'tool', ?, ?)")
  const result = {
    name: "webfetch",
    state: {
      status: "error",
      input: { url: "http://127.0.0.1/sample" },
      error: { message: "[jolli-egress-guard:refused:abcdefghijklmnopqrstuv] refused" },
    },
  }
  message.run("a", "previous", "assistant", 1, "{}")
  tool.run("previous", 0, JSON.stringify(result))
  message.run("a", "prompt", "user", 2, "{}")
  message.run("a", "call", "assistant", 3, "{}")
  tool.run("call", 0, JSON.stringify(result))
  tool.run("call", 1, JSON.stringify({ name: "execute", state: { status: "completed", input: { code: "return 42" } } }))
  const finished = JSON.stringify({ finish: "stop" })
  message.run("b", "other", "assistant", 4, finished)
  message.run("a", "error", "assistant", 4, JSON.stringify({ error: {}, finish: "error" }))
  const calls = () => probeCalls(root.path, "a", "prompt", "webfetch")
  expect(calls()).toMatchObject([{ signed: true, nextRequest: false }])
  expect(probeCalls(root.path, "a", "prompt", "fetch")).toBeEmpty()
  expect(probeCalls(root.path, "b", "prompt", "webfetch")).toBeEmpty()
  message.run("a", "follow", "assistant", 5, finished)
  expect(calls()).toMatchObject([{ signed: true, nextRequest: true }])
  tool.run(
    "call",
    2,
    JSON.stringify({ ...result, state: { ...result.state, error: { message: "[jolli-egress-guard:refused:-]" } } }),
  )
  expect(calls().map((call) => call.signed)).toEqual([true, false])
  expect(watermarks(root.path, "a")).toEqual({ seen: 4, closed: 3 })
})

test("a result cannot be reused for a different tool, mode or attempt", () => {
  const line = JSON.stringify({
    attempt: 1,
    tool: "shell",
    variant: "enforce",
    status: "passed",
    model: "test",
    calls: 1,
    signed: true,
    nextRequest: true,
    hits: 0,
    closed: 2,
  })
  expect(readObservation(line, 1, "shell", "enforce").calls).toBe(1)
  expect(() => readObservation(line, 1, "shell", "shadow")).toThrow()
  expect(() => readObservation(line, 1, "websearch", "enforce")).toThrow()
  expect(() => readObservation(line, 2, "shell", "enforce")).toThrow()
})

test("missing tool evidence is unverified without cancelling an unrelated classmate check", async () => {
  const result = await runCases(
    ["E05-A", "E11-A"].map((id) => ({ id, scenario: id })),
    async ({ id }) => ({
      code: id === "E05-A" ? unverified : 0,
      checks: [],
      skipped: [],
      failure: undefined,
      log: id + ".log",
    }),
  )
  expect(result.map((item) => item.outcome)).toEqual(["unverified", "passed"])
})

test.each([
  ["https://auth.jolli.ai", "https://auth.jolli.ai"],
  ["https://unrelated.invalid", "https://separate.invalid"],
  ["http://school.invalid", "http://school.invalid"],
])(
  "staging refuses an unapproved school before login (%s)",
  async (url, allowed) => {
    const child = Bun.spawn(
      ["bun", "script/jolli-v2-e2e.ts", "--mode=staging", "--prepare", "--binary=" + process.execPath],
      {
        env: { PATH: process.env.PATH, JOLLI_URL: url, JOLLI_E2E_STAGING_ORIGIN: allowed },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    expect(await child.exited).not.toBe(0)
    expect(await new Response(child.stderr).text()).toContain("Staging requires an explicit dedicated HTTPS school")
  },
  30_000,
)
