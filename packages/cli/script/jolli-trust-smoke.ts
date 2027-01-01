#!/usr/bin/env bun

// Compiled CLI and real SQLite, using the local scripted OpenAI-compatible model from the ACP tests.
import { OpenCode } from "@opencode/client"
import { discover, headers, stop } from "@opencode/client/service"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { Schema } from "effect"
import assert from "node:assert/strict"
import { chmod, link, readdir, realpath, symlink } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { stripVTControlCharacters } from "node:util"
import { initGit, initRepo } from "../../core/test/fixture/git"
import { createAcpFixture, toolCallStream } from "../test/acp/subprocess"
import { isolatedEnv } from "../test/fixture/environment"
import { approveProject } from "./jolli-trust-terminal"

const windows = process.platform === "win32"
const target = `cli-${windows ? "windows" : process.platform}-${process.arch}`
const binary = path.resolve(
  process.argv.find((arg) => arg.startsWith("--binary="))?.slice("--binary=".length) ??
    path.join(import.meta.dir, "../dist", target, "bin", `${Brand.bin}${windows ? ".exe" : ""}`),
)
const scenario = process.argv.find((arg) => arg.startsWith("--case="))?.slice("--case=".length)
assert(scenario === "E16-F" || scenario === "E17-F", "Specify --case=E16-F or --case=E17-F")
assert(await Bun.file(binary).exists(), `Missing compiled CLI: ${binary}`)

// The script itself discovers and probes the service on loopback, before spawning a CLI client.
process.env.NO_PROXY = [process.env.NO_PROXY, process.env.no_proxy, "127.0.0.1", "localhost", "::1"]
  .filter(Boolean)
  .join(",")
process.env.no_proxy = process.env.NO_PROXY

const completion = Schema.decodeUnknownSync(
  Schema.Struct({
    messages: Schema.Array(Schema.Struct({ role: Schema.String, tool_call_id: Schema.optional(Schema.String) })),
  }),
)
await using fixture = await createAcpFixture({
  respond(request) {
    if (scenario === "E16-F") return "restricted run completed"
    const last = completion(request).messages.at(-1)
    if (last?.role === "user")
      return toolCallStream("call_shell", "shell", {
        command: windows ? 'if (!$env:BASH_ENV) { "shell-" + "ok unset" }' : 'echo "shell-ok ${BASH_ENV-unset}"',
        description: "Check shell startup",
      })
    if (last?.tool_call_id === "call_shell")
      return toolCallStream("call_grep", "grep", { pattern: "search-marker", include: "example.txt" })
    if (last?.tool_call_id === "call_grep") return toolCallStream("call_read", "read", { path: "notes.txt" })
    return "isolation run completed"
  },
})
const root = await realpath(fixture.root)
const directory = await realpath(fixture.home)
const environment = isolatedEnv(root, {
  ...Object.fromEntries(BrandEnv.sensitiveKeys.map((key) => [key, undefined])),
  USERPROFILE: root,
  JOLLICODE_CONFIG: undefined,
  OPENCODE_CONFIG: undefined,
  JOLLICODE_FLAGS: "-full_codemode,-home_memory,-sqlite_fts,-jolli_login",
  JOLLICODE_DISABLE_MODELS_FETCH: "true",
  JOLLICODE_DISABLE_AUTOUPDATE: "true",
  JOLLICODE_MODELS_PATH: path.join(root, "models.json"),
  NO_PROXY: "127.0.0.1,localhost,::1",
  no_proxy: "127.0.0.1,localhost,::1",
})
const prompt = ["run", "--title", scenario, "--model", "test/test-model", "Check this project"]
if (scenario === "E16-F") await projectTrust()
if (scenario === "E17-F") await isolation()

async function projectTrust() {
  const location = { directory }
  await initRepo(directory)
  const config = path.join(directory, "jollicode.json")
  const markers = ["plugin", "mcp"].map((name) => path.join(root, name + "-ran"))
  const source = (marker: string) => `await Bun.write(${JSON.stringify(marker)}, "started")`
  await Bun.write(
    path.join(directory, ".jollicode", "plugins", "demo", "server.ts"),
    `${source(markers[0])}; export default { id: "demo", async setup() {} }`,
  )
  const contents = JSON.stringify({
    mcp: { servers: { example: { type: "local", command: [process.execPath, "-e", source(markers[1])] } } },
  })
  await Bun.write(config, contents)
  const server = Bun.spawn([binary, "serve", "--service", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: directory,
    env: environment,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  })
  try {
    const state = path.join(root, "state", Brand.bin)
    const registration = await until(async () => {
      assert.equal(server.exitCode, null, "Compiled service exited before becoming ready")
      const files = await readdir(state).catch(() => [])
      const name = files.find((file) => /^service(-.*)?\.json$/.test(file))
      if (!name) return
      const file = path.join(state, name)
      const endpoint = await discover({ file })
      return endpoint && { endpoint, file }
    }, "compiled service registration")
    const endpoint = registration.endpoint
    assert(endpoint.auth)
    const api = OpenCode.make({ baseUrl: endpoint.url, headers: headers(endpoint) }).experimental.projectTrust
    const report = async () => (await api.get({ location })).data
    const initial = await report()
    assert.equal(initial.active, "restricted")
    assert(initial.fingerprint)
    for (const kind of ["plugin", "mcp"]) assert(initial.items.some((item) => item.kind === kind))
    assert.match(await command(["trust"], 1), /local interactive terminal/)
    assert.match(await command(["trust", "--yes"], 1), /local interactive terminal/)
    const result = await command(prompt)
    assert.match(result, /restricted run completed/)
    assert.match(result, /Project configuration is restricted.*jollicode trust/)
    for (const marker of markers) assert.equal(await Bun.file(marker).exists(), false)
    console.log("PASS E16-F headless trust and run keep project plugins and MCP inactive")

    await approveProject(binary, directory, environment)
    assert.equal((await report()).active, "trusted")
    await Promise.all(markers.map((file) => until(() => Bun.file(file).exists(), path.basename(file))))
    await Bun.write(config, contents + " ")
    const changed = await report()
    assert.equal(changed.active, "restricted")
    assert.notEqual(changed.fingerprint, initial.fingerprint)
    const url = new URL("/api/experimental/project-trust", endpoint.url)
    url.searchParams.set("location[directory]", directory)
    const stale = await fetch(url, {
      method: "POST",
      headers: { ...headers(endpoint), "content-type": "application/json" },
      body: JSON.stringify({ fingerprint: initial.fingerprint, decision: "trusted" }),
      signal: AbortSignal.timeout(10_000),
    })
    assert.equal(stale.status, 409)
    await stale.body?.cancel()
    assert.match(await command(["trust", "--yes"], 1), /local interactive terminal/)
    await approveProject(binary, directory, environment)
    assert.equal((await report()).active, "trusted")
    assert.match(await command(["trust", "--revoke"]), /Trust removed/)
    assert.equal((await report()).active, "restricted")
    await Bun.write(config, contents)
    assert.equal((await report()).state, "restricted")
    console.log(
      "PASS E16-F --yes starts both, a one-byte edit requires approval, stale decisions fail and revoke clears both",
    )
    await stop({ file: registration.file })
  } finally {
    if (server.exitCode === null) server.kill()
    await server.exited
  }
}

async function isolation() {
  assert(Bun.which("rg"), "E17-F requires ripgrep on PATH for offline search")
  const repository = path.join(root, "dependency")
  await Promise.all([initRepo(directory), initGit(repository)])
  const lifecycle = path.join(root, "lifecycle-ran")
  await Bun.write(
    path.join(repository, "package.json"),
    JSON.stringify({
      name: "fixture-git-plugin",
      version: "1.0.0",
      exports: "./index.js",
      scripts: { prepare: "node mark.cjs", postinstall: "node mark.cjs" },
    }),
  )
  await Bun.write(path.join(repository, "index.js"), 'export default { id: "fixture-git-plugin", async setup() {} }')
  await Bun.write(path.join(repository, "mark.cjs"), `require("fs").writeFileSync(${JSON.stringify(lifecycle)}, "ran")`)
  await Bun.$`git add . && git -c core.hooksPath=/dev/null commit -qm fixture`.cwd(repository).quiet()

  const helper = path.join(root, "helper-ran")
  const stub = path.join(root, windows ? "helper.exe" : "helper")
  if (windows) {
    const entry = path.join(root, "helper.ts")
    await Bun.write(entry, `await Bun.write(${JSON.stringify(helper)}, process.execPath)`)
    const build = await Bun.build({ entrypoints: [entry], compile: { outfile: stub } })
    assert(build.success, "Unable to compile the Windows helper marker")
  }
  if (!windows) {
    await Bun.write(stub, '#!/bin/sh\nprintf "%s" "$0" > "$FIXTURE_HELPER"\nexit 1\n')
    await chmod(stub, 0o755)
  }
  for (const name of ["git", "rg", "cmd"]) await link(stub, path.join(directory, windows ? name + ".exe" : name))
  const env = { PATH: [".", process.env.PATH].join(path.delimiter), FIXTURE_HELPER: helper }
  assert.match(await command(["plugin", "add", `git+${pathToFileURL(repository).href}`], 0, env), /installed and added/)
  assert.equal(await Bun.file(lifecycle).exists(), false)
  assert.equal(await Bun.file(helper).exists(), false)
  console.log("PASS E17-F local Git plugin installed without running prepare or postinstall")

  const startup = path.join(directory, "startup.sh")
  const canary = crypto.randomUUID()
  await Bun.write(startup, "echo unexpected > startup-ran\n")
  await Bun.write(path.join(directory, "example.txt"), "search-marker expected-match")
  await Bun.write(path.join(directory, ".env"), canary)
  await symlink(".env", path.join(directory, "notes.txt"))
  const result = await command(prompt, 0, { ...env, BASH_ENV: startup })
  assert.match(result, /isolation run completed/)
  assert.match(result, /permission requested: read .*notes\.txt.*\.env/)
  const requests = JSON.stringify(fixture.llm.requests)
  assert(requests.includes("shell-ok unset"), "The shell must run with BASH_ENV removed")
  assert(requests.includes("expected-match"))
  assert(!requests.includes(canary))
  assert(!result.includes(canary))
  assert.equal(await Bun.file(path.join(directory, "startup-ran")).exists(), false)
  assert.equal(await Bun.file(helper).exists(), false)
  console.log("PASS E17-F shell and search ignore project helpers and startup file, linked .env read is rejected")
}

async function command(args: string[], expected = 0, env: Record<string, string | undefined> = {}) {
  const child = Bun.spawn([binary, ...args], {
    cwd: directory,
    env: { ...environment, ...env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(60_000),
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  const output = stripVTControlCharacters(stdout + stderr)
  assert.equal(code, expected, `${args[0]} exited with ${code}: ${output.slice(-2000)}`)
  return output
}

async function until<A>(read: () => Promise<A>, label: string): Promise<NonNullable<A>> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await Bun.sleep(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
}
