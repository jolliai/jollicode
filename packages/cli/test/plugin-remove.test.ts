import { expect, test } from "bun:test"
import { parse } from "jsonc-parser"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("plugin remove handles exact and bare package specs across global layers", async () => {
  await using home = await tmpdir()
  const config = path.join(home.path, "config")
  const legacy = path.join(config, "config.json")
  const json = path.join(config, "jollicode.json")
  const jsonc = path.join(config, "jollicode.jsonc")
  const cli = path.join(config, "cli.json")
  const project = path.join(home.path, "jollicode.json")
  const plugin = "@example/plugin"
  const exact = plugin + "@1.2.3"
  const range = plugin + "@^2.0.0"
  const tag = plugin + "@beta"
  const git = plugin + "@github:example/plugin"
  const similar = plugin + "-extra@1.2.3"
  await Promise.all([
    Bun.write(legacy, JSON.stringify({ plugin: [[exact, { old: true }], range, git, "keep-legacy"], shell: "bash" })),
    Bun.write(
      json,
      JSON.stringify({ plugins: [{ package: exact, options: { new: true } }, { package: range }, similar] }),
    ),
    Bun.write(jsonc, `{\n  // Keep this comment\n  "plugins": ["${tag}", "keep-jsonc"],\n}\n`),
    Bun.write(cli, JSON.stringify({ plugins: [exact, tag, "keep-tui"] })),
    Bun.write(project, JSON.stringify({ plugins: [plugin] })),
  ])

  async function remove(spec: string) {
    const child = Bun.spawn(
      [
        process.execPath,
        `--config=${path.join(import.meta.dir, "../bunfig.toml")}`,
        "run",
        path.join(import.meta.dir, "../src/index.ts"),
        "plugin",
        "remove",
        spec,
      ],
      {
        cwd: home.path,
        env: isolatedEnv(home.path, { JOLLICODE_CLI_CONFIG_CONTENT: undefined }),
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(15_000),
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 })
    return stdout
  }

  await remove(exact)
  expect(await Bun.file(legacy).json()).toEqual({ plugin: [range, git, "keep-legacy"], shell: "bash" })
  expect(await Bun.file(json).json()).toEqual({ plugins: [{ package: range }, similar] })
  expect((await Bun.file(cli).json()).plugins).toEqual([tag, "keep-tui"])

  const stdout = await remove(plugin)
  expect(await Bun.file(legacy).json()).toEqual({ plugin: [git, "keep-legacy"], shell: "bash" })
  expect(await Bun.file(json).json()).toEqual({ plugins: [similar] })
  const text = await Bun.file(jsonc).text()
  expect(text).toContain("// Keep this comment")
  expect(parse(text, [], { allowTrailingComma: true })).toEqual({ plugins: ["keep-jsonc"] })
  expect((await Bun.file(cli).json()).plugins).toEqual(["keep-tui"])
  expect(await Bun.file(project).json()).toEqual({ plugins: [plugin] })
  for (const file of [legacy, json, jsonc, cli]) expect(stdout).toContain(file)
})
