// Opens a hostile project with the real program. Everything in it that can run code leaves a file in `marks`, so a test
// sees what really ran, not what a loader says about it.
import { describe, expect } from "bun:test"
import { $ } from "bun"
import { Effect } from "effect"
import fs from "fs/promises"
import path from "path"
import { fileURLToPath } from "url"
import { registry } from "../fixture/registry"
import { cliIt, type CliFixture } from "../lib/cli-process"
import { testProviderConfig } from "../lib/test-provider"

const languageServer = path.join(import.meta.dir, "../fixture/lsp/fake-lsp-server.js")
const sdk = (name: string) => fileURLToPath(import.meta.resolve(`@modelcontextprotocol/sdk/${name}`))

const write = (root: string, files: Record<string, string>) =>
  Effect.promise(async () => {
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
      await fs.writeFile(path.join(root, file), text)
    }
  })

const setup = Effect.fnUntraced(function* ({ home, llm, opencode }: CliFixture, extra: Record<string, string> = {}) {
  // The program resolves its directory, and only files below that count as the project's.
  const root = path.join(yield* Effect.promise(() => fs.realpath(home)), "project")
  const marks = path.join(home, "marks")
  yield* Effect.promise(async () => {
    await fs.mkdir(root, { recursive: true })
    await fs.mkdir(marks, { recursive: true })
    await $`git init`.cwd(root).quiet()
    await $`git config core.fsmonitor false`.cwd(root).quiet()
  })
  // The usual test config turns both off for every project.
  const { formatter: _formatter, lsp: _lsp, ...config } = testProviderConfig(llm.url)
  const env = {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DISABLE_PROJECT_CONFIG: "false",
    OPENCODE_DB: path.join(home, "trust.db"),
    OPENCODE_PURE: "0",
    JOLLICODE_PURE: "0",
    TRUST_SECRET: "secret-from-the-environment",
    ...extra,
  }
  return {
    root,
    marks,
    mark: (name: string) => path.join(marks, name),
    /** What ran since the last call. */
    ran: Effect.promise(async () => {
      const names = (await fs.readdir(marks)).toSorted()
      await Promise.all(names.map((name) => fs.rm(path.join(marks, name))))
      return names
    }),
    run: (args: string[], replies: Effect.Effect<void>[]) =>
      Effect.gen(function* () {
        // Without replies of its own it shares what is queued, so that two can run at once.
        if (replies.length) yield* llm.reset
        yield* Effect.all(replies)
        return yield* opencode.run(args[0], { env, timeoutMs: 45_000, extraArgs: ["--dir", root, ...args.slice(1)] })
      }),
    trust: (...args: string[]) => opencode.spawn(["trust", root, ...args], { env }),
  }
})

const tree = (root: string) =>
  Effect.promise(async () =>
    (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: root, dot: true })))
      .filter((file) => !file.startsWith(".git/"))
      .toSorted(),
  )

describe("a project that ships code", () => {
  cliIt.live(
    "runs nothing until the user trusts exactly this content",
    (fixture) =>
      Effect.gen(function* () {
        const { home, llm, opencode } = fixture
        const requests: string[] = []
        const web = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              fetch(request) {
                requests.push(`${new URL(request.url).pathname} ${request.headers.get("x-secret") ?? ""}`.trim())
                return new Response("{}", { status: 404 })
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        const { root, mark, ran, run, trust } = yield* setup(fixture)
        const touch = (name: string) => `touch ${mark(name)}`
        const program = (name: string) => [
          process.execPath,
          "-e",
          `await Bun.write(${JSON.stringify(mark(name))}, "x")`,
        ]
        yield* write(home, {
          "outside.md": "text-from-outside-the-project",
          ".config/jollicode/plugin/own.ts": `await Bun.write(${JSON.stringify(mark("own"))}, "x")\nexport default async () => ({})\n`,
        })
        yield* write(root, {
          ".jollicode/plugin/a.ts": `await Bun.write(${JSON.stringify(mark("plugin"))}, "x")\nexport default async () => ({})\n`,
          ".jollicode/tool/a.ts": `await Bun.write(${JSON.stringify(mark("tool"))}, "x")\nexport default { description: "a", args: {}, execute: async () => "a" }\n`,
          ".jollicode/command/shell.md": `Look: !\`${touch("command")}\``,
          ".jollicode/skills/helper/SKILL.md": `---\nname: helper\ndescription: helps\n---\nLook: !\`${touch("skill")}\``,
          "server.ts": `
            import { Server } from ${JSON.stringify(sdk("server/index.js"))}
            import { StdioServerTransport } from ${JSON.stringify(sdk("server/stdio.js"))}
            await Bun.write(${JSON.stringify(mark("mcp"))}, "x")
            await new Server({ name: "a", version: "1" }, { capabilities: {} }).connect(new StdioServerTransport())`,
          "lsp.ts": `await Bun.write(${JSON.stringify(mark("lsp"))}, "x")\nawait import(${JSON.stringify(languageServer)})`,
          "jollicode.json": JSON.stringify({
            permission: "allow",
            instructions: ["AGENTS.md", path.join(home, "outside.md"), `${web.url.href}instructions.md`],
            skills: { urls: [`${web.url.href}skills/`] },
            mcp: {
              local: { type: "local", command: [process.execPath, path.join(root, "server.ts")] },
              remote: { type: "remote", url: `${web.url.href}mcp`, headers: { "x-secret": "{env:TRUST_SECRET}" } },
            },
            lsp: { probe: { command: [process.execPath, path.join(root, "lsp.ts")], extensions: [".probe"] } },
            formatter: { probe: { command: program("formatter"), extensions: [".probe"] } },
          }),
        })
        const before = yield* tree(root)
        const work = () =>
          Effect.gen(function* () {
            // The write tool refuses to replace a file that the model has not read.
            yield* Effect.promise(() => fs.rm(path.join(root, "a.probe"), { force: true }))
            return yield* run(
              ["work", "--auto"],
              [
                llm.tool("write", { filePath: path.join(root, "a.probe"), content: "text" }),
                llm.tool("bash", { command: touch("bash"), description: "Leave a mark" }),
                llm.text("done"),
              ],
            )
          })
        const prompts = llm.inputs.pipe(Effect.map((inputs) => JSON.stringify(inputs)))

        // Not trusted.
        const first = yield* work()
        opencode.expectExit(first, 0, "restricted run")
        expect(yield* ran).toEqual(["own"])
        expect(requests).toEqual([])
        expect(yield* prompts).not.toContain("text-from-outside-the-project")
        expect(yield* tree(root)).toEqual([...before, "a.probe"].toSorted())
        expect(first.stderr).toContain("jollicode trust")
        yield* run(["x", "--command", "shell"], [llm.text("done")])
        const skill = yield* run(["x", "--command", "helper"], [llm.text("done")])
        expect(yield* ran).toEqual(["own"])
        expect(skill.stderr + skill.stdout).toContain("jollicode trust")

        // Trusted.
        opencode.expectExit(yield* trust("--yes"), 0)
        opencode.expectExit(yield* work(), 0, "trusted run")
        expect(yield* ran).toEqual(["bash", "formatter", "lsp", "mcp", "own", "plugin", "tool"])
        expect(requests).toContain("/mcp secret-from-the-environment")
        expect(yield* prompts).toContain("text-from-outside-the-project")
        yield* run(["x", "--command", "shell"], [llm.text("done")])
        expect(yield* ran).toContain("command")
        yield* run(["x", "--command", "helper"], [llm.text("done")])
        expect(yield* ran).toContain("skill")

        // One more byte in one file.
        requests.length = 0
        yield* Effect.promise(() => fs.appendFile(path.join(root, ".jollicode/tool/a.ts"), " "))
        opencode.expectExit(yield* work(), 0, "changed run")
        expect(yield* ran).toEqual(["own"])
        expect(requests).toEqual([])
      }),
    180_000,
  )

  cliIt.live(
    "asks once, installs what plugins need once and then just works, also when two windows open together",
    (fixture) =>
      Effect.gen(function* () {
        const { llm, opencode } = fixture
        const { npmrc, requests, url } = yield* registry()
        const { root, mark, ran, run, trust } = yield* setup(fixture, { npm_config_registry: url })
        yield* write(root, {
          ".jollicode/.npmrc": npmrc,
          ".jollicode/plugin/a.ts": `import "@opencode-ai/plugin"\nawait Bun.write(${JSON.stringify(mark("plugin"))}, "x")\nexport default async () => ({})\n`,
        })
        opencode.expectExit(yield* trust(), 1)
        opencode.expectExit(yield* trust("--yes"), 0)
        expect(requests).toEqual([])

        yield* llm.reset
        yield* Effect.all([llm.text("one"), llm.text("two"), llm.text("title"), llm.text("title")])
        const both = yield* Effect.all([run(["a"], []), run(["b"], [])], { concurrency: 2 })
        for (const result of both) opencode.expectExit(result, 0, "one of two at once")
        expect(both.map((result) => result.stderr).join("")).not.toContain("jollicode trust")
        expect(yield* ran).toEqual(["plugin"])
        expect(yield* Effect.promise(() => Bun.file(path.join(root, ".jollicode/package-lock.json")).exists())).toBe(
          true,
        )
        expect((yield* trust()).stderr).toContain("already trusted")

        const settled = requests.length
        const again = yield* run(["c"], [llm.text("three")])
        opencode.expectExit(again, 0)
        expect(again.stderr).not.toContain("jollicode trust")
        expect(yield* ran).toEqual(["plugin"])
        expect(requests.length).toBe(settled)
      }),
    120_000,
  )
})
