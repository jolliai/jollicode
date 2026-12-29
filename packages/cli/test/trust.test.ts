import { expect, test } from "bun:test"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { ServiceConfig } from "../src/services/service-config"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("non-interactive shells cannot approve a project but can revoke trust", async () => {
  await using home = await tmpdir()
  const project = path.join(home.path, "project")
  const file = path.join(project, "jollicode.json")
  const contents = JSON.stringify({ commands: { check: { template: "ok" } } })
  const run = (...args: string[]) => trust(home.path, project, ...args)
  await Bun.write(file, contents)
  expect(await run("--yes")).toMatchObject({ code: 1, stderr: expect.stringContaining("local interactive terminal") })
  expect(await run()).toMatchObject({ code: 1, stderr: expect.stringContaining("local interactive terminal") })
  expect(await run("--revoke")).toMatchObject({ code: 0, stdout: expect.stringContaining("Trust removed") })
  await Bun.write(file, "{}")
  expect(await run("--yes")).toMatchObject({ code: 0, stdout: expect.stringContaining("Nothing in this project") })
}, 90000)

test("a failed request shows the reason that the service gave", async () => {
  await using home = await tmpdir()
  const message = "Saved decisions are unavailable."
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) =>
      new URL(request.url).pathname === "/api/experimental/project-trust"
        ? Response.json({ _tag: "ServiceUnavailableError", message }, { status: 503 })
        : Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] }),
  })
  await Bun.write(
    path.join(home.path, "state", "jollicode", ServiceConfig.filename()),
    JSON.stringify({ id: "test", pid: process.pid, version: OPENCODE_VERSION, url: server.url.origin, password: "fixture" }),
  )
  expect(await trust(home.path, home.path, "--revoke")).toMatchObject({
    code: 1,
    stderr: expect.stringMatching(new RegExp("^ServiceUnavailableError: " + message)),
  })
}, 30000)

async function trust(home: string, project: string, ...args: string[]) {
  const child = Bun.spawn(
    [
      process.execPath,
      `--config=${path.join(import.meta.dir, "../bunfig.toml")}`,
      "run",
      path.join(import.meta.dir, "../src/index.ts"),
      "trust",
      project,
      ...args,
    ],
    {
      cwd: path.join(import.meta.dir, ".."),
      env: isolatedEnv(home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}
