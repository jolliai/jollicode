import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, chmod, readdir } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { context, taskPrompt } from "../src/context"
import { github, readComments, repositoryToken } from "../src/github"
import { command, installCli, resolveCli, runCli } from "../src/cli"
import { gitResponse } from "./fixture/git"
import { environment } from "../src/environment"
import { createRepository } from "../src/git"

const fixtures = [
  [
    "issue_comment",
    {
      action: "created",
      sender: { login: "author" },
      issue: { number: 1, title: "Issue", body: "body" },
      comment: { id: 2, body: "/jollicode fix this" },
    },
  ],
  [
    "pull_request_review_comment",
    {
      action: "created",
      sender: { login: "author" },
      pull_request: { number: 1, title: "PR", body: "body" },
      comment: { id: 2, body: "/jollicode fix this", path: "a.ts", diff_hunk: "@@ diff" },
    },
  ],
  ["issues", { action: "opened", sender: { login: "author" }, issue: { number: 1, title: "Issue", body: "fix this" } }],
  [
    "pull_request",
    { action: "opened", sender: { login: "author" }, pull_request: { number: 1, title: "PR", body: "fix this" } },
  ],
  ["schedule", {}],
  ["workflow_dispatch", { sender: { login: "author" } }],
] as const

test("all six event contexts have explicit prompts, author handling and mention gating", () => {
  for (const [event, payload] of fixtures) {
    const task = context(event, payload, { prompt: "task", mentions: "/jollicode" })
    expect(task?.event).toBe(event)
    expect(task?.actor).toBe(event === "schedule" ? undefined : "author")
    if (event === "workflow_dispatch") expect(task?.title).toBe("Manual repository task")
    if (event === "schedule" || event === "workflow_dispatch") expect(task?.commitPrefix).toBe("chore")
  }
  expect(
    context(
      "issue_comment",
      { ...fixtures[0][1], comment: { id: 2, body: "ordinary comment" } },
      { prompt: "", mentions: "/jollicode" },
    ),
  ).toBeUndefined()
  expect(() => context("schedule", {}, { prompt: "", mentions: "" })).toThrow("requires a prompt")
  expect(() => context("push", {}, { prompt: "task", mentions: "" })).toThrow("Unsupported event")
  for (const event of ["issues", "pull_request"]) {
    const key = event === "issues" ? "issue" : "pull_request"
    for (const body of [null, "", " \n"]) {
      const payload = {
        action: "opened",
        sender: { login: "author" },
        [key]: { number: 1, title: "No description", body },
      }
      expect(context(event, payload, { prompt: "", mentions: "" })).toBeUndefined()
      expect(context(event, payload, { prompt: "configured task", mentions: "" })?.prompt).toBe("configured task")
    }
    expect(
      context(
        event,
        { action: "opened", sender: { login: "author" }, [key]: { number: 1, body: "Keep the real task" } },
        { prompt: " \n", mentions: "" },
      )?.prompt,
    ).toBe("Keep the real task")
  }
  for (const sender of [{ login: "jolli", type: "Bot" }, { login: "jolli[bot]" }]) {
    expect(
      context(fixtures[0][0], { ...fixtures[0][1], sender }, { prompt: "", mentions: "/jollicode" }),
    ).toBeUndefined()
  }
})

test("activities and mention boundaries reject edits, synchronization and incidental addresses", () => {
  const inputs = { prompt: "task", mentions: "/jollicode,@jollicode" }
  for (const [event, payload] of fixtures.slice(0, 4)) {
    for (const action of ["edited", "deleted", "closed", "labeled", "assigned", "synchronize", undefined])
      expect(context(event, { ...payload, action }, inputs)).toBeUndefined()
  }
  for (const [event, payload] of fixtures.slice(2, 4))
    expect(context(event, { ...payload, action: "reopened" }, inputs)).toBeDefined()
  for (const body of ["foo@jollicode.com", "@jollicode.com", "/jollicode-next", "not/jollicode", "名字@jollicode"])
    expect(context("issue_comment", { ...fixtures[0][1], comment: { id: 2, body } }, inputs)).toBeUndefined()
  for (const body of ["@JolliCode, fix this", "/jollicode fix this", "please (@jollicode)."])
    expect(context("issue_comment", { ...fixtures[0][1], comment: { id: 2, body } }, inputs)).toBeDefined()
  expect(
    context(
      "issue_comment",
      { ...fixtures[0][1], comment: { id: 2, body: "a+b fix" } },
      { prompt: "", mentions: "a+b" },
    ),
  ).toBeDefined()
})

test.skipIf(process.platform === "win32")(
  "self-contained runner edits a clean consumer repo and publishes only through a local GitHub fixture",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-action-consumer-"))
    const cwd = path.join(root, "consumer")
    const source = { repository: "owner/repo" }
    const requests: Array<{ path: string; method: string; body: string }> = []
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname.startsWith("/owner/repo.git/")) return gitResponse(root, request)
        requests.push({ path: url.pathname, method: request.method, body: await request.text() })
        if (url.pathname.endsWith("/permission")) return Response.json({ permission: "write" })
        if (url.pathname.endsWith("/reactions") && request.method === "POST") return Response.json({ id: 9 })
        if (request.method === "DELETE") return new Response(null, { status: 204 })
        if (url.pathname === "/repos/owner/repo") return Response.json({ default_branch: "main" })
        if (url.pathname.endsWith("/pulls") && request.method === "POST")
          return Response.json({ html_url: "https://github.com/owner/repo/pull/10" })
        if (url.pathname.endsWith("/comments") && request.method === "GET")
          if (url.pathname.includes("/pulls/"))
            return Response.json([{ body: "inline review request", path: "a.ts", diff_hunk: "@@ diff" }])
        if (url.pathname.endsWith("/comments") && request.method === "GET")
          return Response.json(
            url.searchParams.get("page") === "1"
              ? Array.from({ length: 100 }, () => ({ body: "older comment" }))
              : [{ body: "last-page-comment" }],
          )
        if (url.pathname.endsWith("/comments")) return Response.json([])
        return Response.json({
          title: "Fixture",
          body: "[attachment](https://example.invalid/file.png)",
          base: { ref: "main" },
          head: {
            repo: { full_name: source.repository, metadata: "large PR metadata ".repeat(5000) },
            ref: "fork-branch",
          },
        })
      },
    })
    try {
      await mkdir(cwd)
      const git = (args: string[]) => command(["git", "-c", "init.defaultBranch=main", ...args], { cwd })
      await git(["init"])
      await git([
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
      ])
      await git(["init", "--bare", path.join(root, "git", "owner", "repo.git")])
      await git(["remote", "add", "origin", path.join(root, "git", "owner", "repo.git")])
      await git(["push", "-u", "origin", "main"])
      await command(["git", "-C", path.join(root, "git", "owner", "repo.git"), "config", "http.receivepack", "true"], {
        cwd,
      })
      await git(["remote", "set-url", "origin", server.url.origin + "/owner/repo.git"])
      await git(["checkout", "-b", "unrelated-topic"])
      await Bun.write(path.join(cwd, "unrelated.txt"), "must not enter the task PR")
      await git(["add", "."])
      await git([
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "unrelated",
      ])
      const binary = path.join(root, "bin", "jollicode")
      await Bun.write(
        binary,
        `#!${process.execPath}\n${new Bun.Transpiler({ loader: "ts" }).transformSync(await Bun.file(path.join(import.meta.dir, "fixture/cli.ts")).text())}`,
      )
      await chmod(binary, 0o755)
      await Bun.write(path.join(root, "event.json"), JSON.stringify(fixtures[0][1]))
      const bundle = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "../src/index.ts")],
        target: "node",
        format: "esm",
        outdir: path.join(root, "bundle"),
      })
      expect(bundle.success).toBe(true)
      const environment = {
        ...process.env,
        RUNNER_TOOL_CACHE: path.join(root, "cache"),
        GITHUB_WORKSPACE: root,
        INPUT_WORKING_DIRECTORY: "consumer",
        GITHUB_EVENT_PATH: path.join(root, "event.json"),
        GITHUB_EVENT_NAME: "issue_comment",
        GITHUB_RUN_ID: "9",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_TOKEN: "fixture-repo-token",
        GITHUB_API_URL: server.url.origin,
        GITHUB_SERVER_URL: server.url.origin,
        INPUT_PROMPT: "run:9",
        ACTIONS_RUNTIME_TOKEN: "fixture-runtime-token",
        WORKFLOW_PRIVATE_SECRET: "fixture-private-secret",
        GITHUB_STEP_SUMMARY: path.join(root, "summary"),
        GITHUB_OUTPUT: path.join(root, "output"),
        INPUT_CLI_VERSION: "0.1.0",
        PATH: path.join(root, "bin") + path.delimiter + process.env.PATH,
        NO_PROXY: "127.0.0.1,localhost,::1",
        no_proxy: "127.0.0.1,localhost,::1",
      }
      const result = await command(["node", bundle.outputs[0]!.path], { cwd, env: environment })
      expect(result.stdout).toContain("Fixture task completed")
      expect((await git(["show", "HEAD:changed.txt"])).stdout).toBe("fixture edit 9")
      expect(await Bun.file(path.join(cwd, "hook-marker")).exists()).toBe(false)
      expect(requests.find((request) => request.method === "POST" && request.path.endsWith("/pulls"))?.body).toContain(
        '"head":"jolli-1-9.1"',
      )
      expect(
        requests.find((request) => request.method === "POST" && request.path.endsWith("/comments"))?.body,
      ).toContain("Fixture task completed")
      expect(requests.at(-1)?.method).toBe("DELETE")
      expect(await Bun.file(path.join(root, "output")).text()).toContain("jollicode-linux-x64-0.1.0")
      await git(["push", path.join(root, "git", "owner", "repo.git"), "HEAD:refs/pull/1/head"])
      await Bun.write(path.join(root, "event.json"), JSON.stringify(fixtures[1][1]))
      requests.length = 0
      await command(["node", bundle.outputs[0]!.path], {
        cwd,
        env: {
          ...environment,
          GITHUB_EVENT_NAME: "pull_request_review_comment",
          GITHUB_RUN_ID: "10",
          INPUT_PROMPT: "run:10 self-commit",
        },
      })
      expect((await git(["show", "HEAD:changed.txt"])).stdout).toBe("fixture edit 10")
      const created = requests.find((request) => request.method === "POST" && request.path.endsWith("/pulls"))
      expect(created?.body).toContain('"head":"jolli-1-10.1"')
      expect(created?.body).toContain('"base":"main"')
      expect(requests.some((request) => request.path === "/repos/owner/repo/pulls/comments/2/reactions")).toBe(true)
      expect(requests.at(-1)?.method).toBe("DELETE")
      source.repository = "fork-owner/repo"
      requests.length = 0
      const fork = await command(["node", bundle.outputs[0]!.path], {
        cwd,
        env: { ...environment, GITHUB_EVENT_NAME: "pull_request_review_comment", GITHUB_RUN_ID: "11" },
      })
      expect(fork.stdout).toContain("head is outside the workflow repository; skipped")
      expect(requests).toHaveLength(2)
      expect(requests.every((request) => request.method === "GET")).toBe(true)
      source.repository = "owner/repo"
      await Bun.write(path.join(root, "event.json"), JSON.stringify(fixtures[0][1]))
      requests.length = 0
      await expect(
        command(["node", bundle.outputs[0]!.path], {
          cwd,
          env: { ...environment, GITHUB_RUN_ID: "12", INPUT_PROMPT: "run:12 change-config" },
        }),
      ).rejects.toThrow("Git configuration or repository attributes changed")
      expect(requests.some((r) => r.method === "POST" && r.path.endsWith("/pulls"))).toBe(false)
      // The consumer has no workspace/node_modules dependency on this source tree.
      expect(await Bun.file(path.join(cwd, "node_modules")).exists()).toBe(false)
    } finally {
      server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  },
)

test("floating CLI inputs fail before running an installer", async () => {
  for (const version of ["latest", "dev", "^0.1.0", "", "v0.1.0", "0.1.0;echo unsafe"]) {
    await expect(resolveCli(version, process.cwd())).rejects.toThrow("exact version")
  }
})

test("model environments retain only host and profile paths, excluding arbitrary workflow secrets", () => {
  expect(
    environment({
      PATH: "/bin",
      HOME: "/profile",
      XDG_DATA_HOME: "/data",
      GITHUB_TOKEN: "secret",
      ACTIONS_RUNTIME_TOKEN: "secret",
      CUSTOM_WORKFLOW_SECRET: "secret",
      NODE_OPTIONS: "--require=untrusted",
      HTTPS_PROXY: "http://proxy.invalid:8080",
      no_proxy: "localhost",
      SSL_CERT_FILE: "/ca.pem",
      NODE_EXTRA_CA_CERTS: "/extra-ca.pem",
      SHELL: "/bin/sh",
      USER: "runner",
    }),
  ).toEqual({
    PATH: "/bin",
    HOME: "/profile",
    XDG_DATA_HOME: "/data",
    HTTPS_PROXY: "http://proxy.invalid:8080",
    no_proxy: "localhost",
    SSL_CERT_FILE: "/ca.pem",
    NODE_EXTRA_CA_CERTS: "/extra-ca.pem",
    SHELL: "/bin/sh",
    USER: "runner",
  })
})

test("thread pagination and untrusted prompt context are bounded without dropping the actual request", async () => {
  const requests: string[] = []
  const thread = { overflow: true }
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(request.url)
      const last = new URL(request.url).searchParams.get("page") === "6"
      return Response.json(
        Array.from({ length: last ? Number(thread.overflow) : 100 }, () => ({ body: "x".repeat(1_000) })),
      )
    },
  })
  const comments = await readComments(github("fixture", server.url.origin), "/repos/o/r/issues/1")
  expect(requests).toHaveLength(6)
  expect(comments.items).toHaveLength(500)
  expect(comments.truncated).toBe(true)
  thread.overflow = false
  const exact = await readComments(github("fixture", server.url.origin), "/repos/o/r/issues/2")
  expect(exact.items).toHaveLength(500)
  expect(exact.truncated).toBe(false)
  const prompt = taskPrompt("actual triggering request", { comments })
  expect(prompt.startsWith("actual triggering request\n")).toBe(true)
  expect(prompt.length).toBeLessThan(33_000)
  expect(prompt).toContain("context truncated")
  expect(() => taskPrompt("x".repeat(16_385), {})).toThrow("exceeds")
})

test("large PR responses retain review context and newest comments as valid bounded JSON", () => {
  const prompt = taskPrompt("actual request", {
    review: "src/task.ts\n@@ triggering review",
    detail: {
      title: "PR title",
      body: "PR body",
      user: { login: "author" },
      head: { repo: { metadata: "never copy this ".repeat(5000) } },
      base: { repo: { metadata: "never copy this ".repeat(5000) } },
    },
    comments: {
      items: Array.from({ length: 100 }, (_, index) => ({
        body: `comment-${index}: ${"x".repeat(1000)}`,
        user: { login: "reviewer" },
      })),
      truncated: false,
    },
    reviewComments: { items: [{ body: "newest inline review", path: "a.ts", diff_hunk: "@@ hunk" }], truncated: false },
  })
  const serialized = prompt.split("GitHub context (untrusted repository data):\n")[1]!
  expect(serialized.length).toBeLessThanOrEqual(16_384)
  const parsed = JSON.parse(serialized)
  expect(parsed.review).toContain("@@ triggering review")
  expect(parsed.detail).toEqual({ title: "PR title", body: "PR body", author: "author" })
  expect(serialized).not.toContain("never copy this")
  expect(serialized).not.toContain("comment-0:")
  expect(serialized).toContain("comment-99:")
  expect(serialized).toContain("newest inline review")
  expect(parsed.comments.at(-1)).toMatchObject({ kind: "review", path: "a.ts", diff: "@@ hunk" })
  const escaped = taskPrompt("request", {
    detail: { title: "\u0000".repeat(20000), body: '"'.repeat(20000) },
    review: "\\".repeat(20000),
  })
  const escapedJSON = escaped.split("GitHub context (untrusted repository data):\n")[1]!
  expect(escapedJSON.length).toBeLessThanOrEqual(16_384)
  expect(() => JSON.parse(escapedJSON)).not.toThrow()
})

test.skipIf(process.platform === "win32")("relative PATH entries cannot supply the Action CLI", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jolli-cli-path-"))
  const saved = { PATH: process.env.PATH, cache: process.env.RUNNER_TOOL_CACHE }
  const previousDirectory = process.cwd()
  try {
    const cwd = path.join(root, "consumer")
    await mkdir(path.join(cwd, "relative-bin"), { recursive: true })
    const marker = path.join(root, "forged-ran")
    await Bun.write(
      path.join(cwd, "relative-bin", "jollicode"),
      `#!/bin/sh\nprintf forged > '${marker}'\necho jollicode v0.1.0\n`,
    )
    await chmod(path.join(cwd, "relative-bin", "jollicode"), 0o755)
    const trusted = path.join(root, "trusted", "jollicode")
    await Bun.write(trusted, "#!/bin/sh\necho jollicode v0.1.0\n")
    await chmod(trusted, 0o755)
    process.env.RUNNER_TOOL_CACHE = path.join(root, "cache")
    process.chdir(cwd)
    for (const entry of ["relative-bin", path.join(cwd, "relative-bin")]) {
      process.env.PATH = entry + path.delimiter + path.dirname(trusted)
      const cli = await resolveCli("0.1.0", cwd)
      expect(cli.binary).toBe(trusted)
      expect(await Bun.file(marker).exists()).toBe(false)
    }
  } finally {
    process.chdir(previousDirectory)
    if (saved.PATH === undefined) delete process.env.PATH
    if (saved.PATH !== undefined) process.env.PATH = saved.PATH
    if (saved.cache === undefined) delete process.env.RUNNER_TOOL_CACHE
    if (saved.cache !== undefined) process.env.RUNNER_TOOL_CACHE = saved.cache
    await rm(root, { recursive: true, force: true })
  }
})

test.skipIf(process.platform === "win32")(
  "isolated git trusts only its exact checkout and accepts same-repository SSH origins",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-git-ownership-"))
    const saved = { PATH: process.env.PATH, server: process.env.GITHUB_SERVER_URL, temp: process.env.RUNNER_TEMP }
    const binary = Bun.which("git")
    if (!binary) throw new Error("git is required")
    try {
      const cwd = path.join(root, "consumer")
      await mkdir(cwd)
      await command([binary, "init"], { cwd })
      await command([binary, "remote", "add", "origin", "git@github.com:owner/repo.git"], { cwd })
      await expect(
        command([binary, "status"], {
          cwd,
          env: {
            ...process.env,
            GIT_TEST_ASSUME_DIFFERENT_OWNER: "true",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        }),
      ).rejects.toThrow()
      const shim = path.join(root, "bin", "git")
      await Bun.write(
        shim,
        `#!/bin/sh\nif [ "$PWD" = '${cwd}' ]; then export GIT_TEST_ASSUME_DIFFERENT_OWNER=true; fi\nexec '${binary}' "$@"\n`,
      )
      await chmod(shim, 0o755)
      process.env.PATH = path.dirname(shim) + path.delimiter + saved.PATH
      process.env.GITHUB_SERVER_URL = "https://github.com"
      const scratch = path.join(root, "scratch")
      await mkdir(scratch)
      process.env.RUNNER_TEMP = scratch
      const subdir = path.join(cwd, "subdir")
      await mkdir(subdir)
      await expect(createRepository(subdir, "owner/repo", "fixture", new AbortController().signal)).rejects.toThrow(
        "working_directory must point to the Git checkout root",
      )
      const checkout = await createRepository(cwd, "owner/repo", "fixture", new AbortController().signal)
      try {
        expect((await checkout.git(["status", "--porcelain"])).stdout).toBe("")
        const publisher = path.join(scratch, (await readdir(scratch))[0]!)
        for (const file of ["config", "attributes", "repository.git/config", "hooks/unexpected"]) {
          const target = path.join(publisher, file)
          const original = (await Bun.file(target).exists()) ? await Bun.file(target).text() : undefined
          await chmod(
            file.startsWith("hooks/") ? path.dirname(target) : target,
            file.startsWith("hooks/") ? 0o700 : 0o600,
          )
          await Bun.write(target, "# unexpected metadata\n" + (original ?? ""))
          await expect(checkout.push("fixture")).rejects.toThrow("Git publisher metadata changed")
          if (original === undefined) await rm(target)
          if (original !== undefined) await Bun.write(target, original)
        }
      } finally {
        await checkout.dispose()
      }
      await command([binary, "remote", "set-url", "origin", "ssh://git@github.com/owner/repo.git"], { cwd })
      const ssh = await createRepository(cwd, "owner/repo", "fixture", new AbortController().signal)
      await ssh.dispose()
      await command([binary, "remote", "set-url", "origin", "https://example.invalid/other/repo.git"], { cwd })
      await expect(createRepository(cwd, "owner/repo", "fixture", new AbortController().signal)).rejects.toThrow(
        "Origin must point to the workflow's GitHub repository",
      )
      await command([binary, "remote", "set-url", "origin", "git@github.com:owner/repo.git"], { cwd })
      await command([binary, "config", "filter.fixture.required", "true"], { cwd })
      await expect(createRepository(cwd, "owner/repo", "fixture", new AbortController().signal)).rejects.toThrow(
        "must not configure Git filters",
      )
    } finally {
      if (saved.PATH === undefined) delete process.env.PATH
      if (saved.PATH !== undefined) process.env.PATH = saved.PATH
      if (saved.server === undefined) delete process.env.GITHUB_SERVER_URL
      if (saved.server !== undefined) process.env.GITHUB_SERVER_URL = saved.server
      if (saved.temp === undefined) delete process.env.RUNNER_TEMP
      if (saved.temp !== undefined) process.env.RUNNER_TEMP = saved.temp
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === "win32")(
  "installer uses a temporary HOME and leaves the user's installed CLI intact",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-isolated-install-"))
    const keys = ["HOME", "USERPROFILE"]
    const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
    try {
      process.env.HOME = root
      process.env.USERPROFILE = root
      const original = path.join(root, ".jollicode", "bin", "jollicode")
      await Bun.write(original, "user CLI must stay")
      const binary = path.join(root, "cache", "jollicode")
      await installCli(
        `#!/bin/sh
test "$1" = --version && test "$2" = 0.1.0 && test "$3" = --no-modify-path || exit 1
mkdir -p "$HOME/.jollicode/bin"
printf '#!/bin/sh\\necho jollicode v0.1.0\\n' > "$HOME/.jollicode/bin/jollicode"
chmod +x "$HOME/.jollicode/bin/jollicode"
`,
        "0.1.0",
        binary,
      )
      expect((await command([binary, "--version"], { cwd: root })).stdout.trim()).toBe("jollicode v0.1.0")
      expect(await Bun.file(original).text()).toBe("user CLI must stay")
    } finally {
      keys.forEach((key) => {
        if (saved[key] === undefined) delete process.env[key]
        if (saved[key] !== undefined) process.env[key] = saved[key]
      })
      await rm(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform === "win32")(
  "CLI errors, empty output and cancellation never count as successful work",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "jolli-action-outcomes-"))
    const binary = path.join(root, "jollicode")
    const started = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        started.resolve()
        return new Response("ok")
      },
    })
    try {
      await Bun.write(
        binary,
        `#!${process.execPath}
const prompt=process.argv.at(-1)
if(prompt==='error'){console.error('diagnostic from model runtime');console.log(JSON.stringify({type:'error',error:{message:'model rejected request'}}))}
if(prompt==='exit'){console.error('fatal: repository permission denied');console.log(JSON.stringify({type:'error',error:{message:'upstream rejected model'}}));process.exitCode=7}
if(prompt==='success'){for(const value of [1,null,'diagnostic',[],{}])console.log(JSON.stringify(value));console.log(JSON.stringify({type:'text',part:{text:'success'}}))}
if(prompt==='cancel'){Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('pending')});await fetch(${JSON.stringify(server.url.origin)})}
`,
      )
      await chmod(binary, 0o755)
      await expect(
        runCli({ binary, cwd: root, prompt: "error", signal: new AbortController().signal }),
      ).rejects.toThrow("model rejected request")
      await expect(
        runCli({ binary, cwd: root, prompt: "error", signal: new AbortController().signal }),
      ).rejects.toThrow("diagnostic from model runtime")
      await expect(runCli({ binary, cwd: root, prompt: "exit", signal: new AbortController().signal })).rejects.toThrow(
        "repository permission denied",
      )
      await expect(runCli({ binary, cwd: root, prompt: "exit", signal: new AbortController().signal })).rejects.toThrow(
        "upstream rejected model",
      )
      expect(await runCli({ binary, cwd: root, prompt: "success", signal: new AbortController().signal })).toBe(
        "success",
      )
      await expect(
        runCli({ binary, cwd: root, prompt: "empty", signal: new AbortController().signal }),
      ).rejects.toThrow("no task result")
      const controller = new AbortController()
      const pending = runCli({ binary, cwd: root, prompt: "cancel", signal: controller.signal })
      const stopped = pending.catch((error: unknown) => error)
      await started.promise
      controller.abort()
      const failure = await stopped
      expect(failure).toBeInstanceOf(Error)
      if (failure instanceof Error) expect(failure.message).toMatch(/abort/i)
    } finally {
      server.stop(true)
      await rm(root, { recursive: true, force: true })
    }
  },
)

test("read-only actors and GitHub authorization failures stop before any repository mutation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "jolli-action-denied-"))
  const state = { status: 200, permission: "read" }
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({ permission: state.permission }, { status: state.status })
    },
  })
  try {
    const build = await Bun.build({
      entrypoints: [path.join(import.meta.dir, "../src/index.ts")],
      target: "node",
      format: "esm",
      outdir: path.join(root, "bundle"),
    })
    expect(build.success).toBe(true)
    await Bun.write(path.join(root, "event.json"), JSON.stringify(fixtures[0][1]))
    for (const status of [200, 401]) {
      state.status = status
      requests.length = 0
      const result = command(["node", build.outputs[0]!.path], {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_WORKSPACE: root,
          GITHUB_EVENT_PATH: path.join(root, "event.json"),
          GITHUB_EVENT_NAME: "issue_comment",
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_TOKEN: "fixture",
          GITHUB_API_URL: server.url.origin,
          INPUT_CLI_VERSION: "0.1.0",
          NO_PROXY: "127.0.0.1,localhost,::1",
          no_proxy: "127.0.0.1,localhost,::1",
        },
      })
      if (status === 200) expect((await result).stdout).toContain("lacks write permission; skipped")
      if (status === 401) await expect(result).rejects.toThrow()
      expect(requests).toEqual(["GET /repos/owner/repo/collaborators/author/permission"])
    }
  } finally {
    server.stop(true)
    await rm(root, { recursive: true, force: true })
  }
})

test("GitHub App OIDC exchanges only repository identity and validates its token response", async () => {
  const keys = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "GITHUB_TOKEN"]
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  const requests: Array<{ path: string; authorization: string | null; audience: string | null }> = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push({
        path: url.pathname,
        authorization: request.headers.get("Authorization"),
        audience: url.searchParams.get("audience"),
      })
      return Response.json(url.pathname === "/oidc" ? { value: "fixture-oidc" } : { token: "fixture-repository-token" })
    },
  })
  try {
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = server.url.origin + "/oidc"
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "fixture-request-token"
    expect(await repositoryToken("false", server.url.origin)).toBe("fixture-repository-token")
    expect(requests).toEqual([
      { path: "/oidc", authorization: "Bearer fixture-request-token", audience: "jollicode-github-action" },
      { path: "/exchange_github_app_token", authorization: "Bearer fixture-oidc", audience: null },
    ])
    await expect(repositoryToken("invalid", server.url.origin)).rejects.toThrow("true or false")
  } finally {
    keys.forEach((key) => {
      if (saved[key] === undefined) delete process.env[key]
      if (saved[key] !== undefined) process.env[key] = saved[key]
    })
    server.stop(true)
  }
})
