// Artifact acceptance, deliberately separate from unit tests: pass a compiled CLI, never read dist implicitly.
import assert from "node:assert/strict"
import { copyFile, mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { command } from "../src/cli"
import { record } from "../src/context"
import { isolatedEnv } from "../../packages/cli/test/fixture/environment"
import { gitResponse } from "../test/fixture/git"

const binary = process.argv[2]
if (!binary) throw new Error("Usage: bun script/smoke.ts /absolute/compiled/jollicode")
const root = await mkdtemp(path.join(tmpdir(), "jolli-action-real-cli-"))
const state = { git: root }
const calls: Array<{ method: string; path: string; body: string }> = []
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname.startsWith("/owner/repo.git/")) return gitResponse(state.git, request)
    if (url.pathname.startsWith("/github/")) {
      calls.push({ method: request.method, path: url.pathname, body: await request.text() })
      if (url.pathname.endsWith("/permission")) return Response.json({ permission: "write" })
      if (url.pathname.endsWith("/reactions") && request.method === "POST") return Response.json({ id: 9 })
      if (request.method === "DELETE") return new Response(null, { status: 204 })
      if (url.pathname === "/github/repos/owner/repo") return Response.json({ default_branch: "main" })
      if (url.pathname.endsWith("/pulls") && request.method === "POST")
        return Response.json({ html_url: "https://github.com/owner/repo/pull/99" })
      if (url.pathname.endsWith("/comments")) return Response.json([])
      return Response.json({ title: "Fixture", body: "local context" })
    }
    const body = record(await request.json())
    const called =
      Array.isArray(body.messages) && body.messages.some((message: unknown) => record(message).role === "tool")
    const delta = called
      ? { role: "assistant", content: "Fixture task settled." }
      : {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_write",
              type: "function",
              function: {
                name: "write",
                arguments: JSON.stringify({ path: "fixture-edit.txt", content: "edited by real tool" }),
              },
            },
            {
              index: 1,
              id: "call_shell",
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({ command: "printf command-ok > fixture-command.txt" }),
              },
            },
          ],
        }
    const chunks = [
      {
        id: "fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture",
        choices: [{ index: 0, delta, finish_reason: null }],
      },
      {
        id: "fixture",
        choices: [{ index: 0, delta: {}, finish_reason: called ? "stop" : "tool_calls" }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      },
    ]
    return new Response(chunks.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    })
  },
})
const before = { ...process.env }
try {
  await mkdir(path.join(root, "bin"))
  await symlink(binary, path.join(root, "bin", "jollicode"))
  const bundle = path.join(root, "runner.mjs")
  // Artifact acceptance runs the exact file referenced by action.yml, outside its source checkout.
  await copyFile(path.join(import.meta.dir, "../dist/runner.mjs"), bundle)
  const installed = await command([binary, "--version"], { cwd: root })
  const version = installed.stdout.trim().split(/\s+/).at(-1)?.replace(/^v/, "")
  assert.ok(version)
  await Bun.write(
    path.join(root, "event.json"),
    JSON.stringify({
      action: "created",
      sender: { login: "author" },
      issue: { number: 1, title: "Fixture", body: "fixture" },
      comment: { id: 2, body: "/jollicode fixture" },
    }),
  )
  for (const denied of [false, true]) {
    const cwd = path.join(root, denied ? "denied" : "allowed")
    await mkdir(cwd)
    await command(["git", "init", "--initial-branch=main"], { cwd })
    await command(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "test: fixture",
      ],
      { cwd },
    )
    state.git = path.join(root, denied ? "deny-transport" : "allow-transport")
    const remote = path.join(state.git, "git", "owner", "repo.git")
    await command(["git", "init", "--bare", remote], { cwd })
    await command(["git", "remote", "add", "origin", remote], { cwd })
    await command(["git", "push", "origin", "main"], { cwd })
    await command(["git", "-C", remote, "config", "http.receivepack", "true"], { cwd })
    await command(["git", "remote", "set-url", "origin", server.url.origin + "/owner/repo.git"], { cwd })
    const config = {
      experimental: { jolli_login: false, full_codemode: false },
      providers: {
        fixture: {
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: server.url.origin + "/v1", apiKey: "fixture" },
          models: {
            model: {
              package: "@opencode/ai/providers/openai-compatible",
              type: "chat",
              capabilities: { tools: true, input: ["text"], output: ["text"] },
              limit: { context: 32000, output: 4000 },
            },
          },
        },
      },
      permissions: denied ? [{ action: "*", resource: "*", effect: "deny" }] : [],
    }
    Object.assign(
      process.env,
      isolatedEnv(path.join(root, denied ? "deny-profile" : "allow-profile"), {
        JOLLICODE_CONFIG_CONTENT: JSON.stringify(config),
        JOLLICODE_FLAGS: "-jolli_login,-full_codemode",
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      }),
    )
    await Bun.write(path.join(process.env.XDG_CONFIG_HOME!, "jollicode", "jollicode.json"), JSON.stringify(config))
    calls.length = 0
    const output = await command(["node", bundle], {
      cwd,
      signal: AbortSignal.timeout(60_000),
      env: {
        ...process.env,
        PATH: path.join(root, "bin") + path.delimiter + process.env.PATH,
        GITHUB_EVENT_PATH: path.join(root, "event.json"),
        GITHUB_EVENT_NAME: "issue_comment",
        GITHUB_WORKSPACE: root,
        INPUT_WORKING_DIRECTORY: denied ? "denied" : "allowed",
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_RUN_ID: denied ? "2" : "1",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_API_URL: server.url.origin + "/github",
        GITHUB_SERVER_URL: server.url.origin,
        RUNNER_TOOL_CACHE: path.join(root, "cache"),
        GITHUB_TOKEN: "fixture-repository-token",
        INPUT_CLI_VERSION: version,
        INPUT_MODEL: "fixture/model",
        INPUT_USE_GITHUB_TOKEN: "true",
      },
    })
    assert.match(output.stdout, /Fixture task settled/)
    assert.ok(
      calls.some(
        (call) =>
          call.method === "POST" && call.path.endsWith("/comments") && call.body.includes("Fixture task settled"),
      ),
    )
    assert.equal(
      calls.some((call) => call.method === "POST" && call.path.endsWith("/pulls")),
      !denied,
    )
    assert.equal(calls.at(-1)?.method, "DELETE")
    if (!denied) {
      assert.equal(await Bun.file(path.join(cwd, "fixture-edit.txt")).text(), "edited by real tool")
      assert.equal(await Bun.file(path.join(cwd, "fixture-command.txt")).text(), "command-ok")
    }
    if (denied) {
      assert.equal(await Bun.file(path.join(cwd, "fixture-edit.txt")).exists(), false)
      assert.equal(await Bun.file(path.join(cwd, "fixture-command.txt")).exists(), false)
    }
    console.log(
      JSON.stringify({
        compiledCLI: binary,
        denied,
        runnerBundle: "standalone",
        reply: "local API",
        fileAndCommand: denied ? "both blocked" : "both completed",
      }),
    )
  }
} finally {
  Object.keys(process.env)
    .filter((key) => !(key in before))
    .forEach((key) => delete process.env[key])
  Object.assign(process.env, before)
  server.stop(true)
  await rm(root, { recursive: true, force: true })
}
