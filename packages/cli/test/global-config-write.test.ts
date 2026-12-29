import { expect, test } from "bun:test"
import { Global } from "@opencode/util/global"
import path from "node:path"
import { resolveConfigPath } from "../src/commands/handlers/mcp/add"
import { writePluginConfig } from "../src/commands/handlers/plugin/add"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("mcp add says that a project server still needs approval", async () => {
  await using home = await tmpdir()
  const cli = Bun.spawn(
    [
      process.execPath,
      `--config=${path.join(import.meta.dir, "../bunfig.toml")}`,
      "run",
      path.join(import.meta.dir, "../src/index.ts"),
      ...["mcp", "add", "example", "--url", "https://example.com/mcp"],
    ],
    { cwd: home.path, env: isolatedEnv(home.path), stdout: "pipe", stderr: "pipe" },
  )
  expect(await new Response(cli.stdout).text()).toContain("Run jollicode trust")
  expect(await cli.exited).toBe(0)
})

test("mcp add --global writes to the existing legacy configuration", async () => {
  await using home = await tmpdir()
  const directory = path.join(home.path, "config")
  const legacy = path.join(directory, Global.globalConfigNames[0])
  await Bun.write(legacy, JSON.stringify({ shell: "bash" }))
  const cli = Bun.spawn(
    [
      process.execPath,
      `--config=${path.join(import.meta.dir, "../bunfig.toml")}`,
      "run",
      path.join(import.meta.dir, "../src/index.ts"),
      "mcp",
      "add",
      "--global",
      "example",
      "--url",
      "https://example.com/mcp",
    ],
    { cwd: home.path, env: isolatedEnv(home.path), stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(cli.stdout).text(),
    new Response(cli.stderr).text(),
    cli.exited,
  ])
  expect({ stderr, exitCode }).toEqual({ stderr: "", exitCode: 0 })
  expect(stdout).toContain(legacy)
  expect(await Bun.file(legacy).json()).toEqual({
    shell: "bash",
    mcp: { servers: { example: { type: "remote", url: "https://example.com/mcp" } } },
  })
  expect(await Bun.file(path.join(directory, Global.configNames[1])).exists()).toBe(false)
})

test("plugin add detects existing declarations across global files and writes to the preferred file", async () => {
  await using directory = await tmpdir()
  const legacy = path.join(directory.path, Global.globalConfigNames[0])
  const json = path.join(directory.path, Global.configNames[0])
  const jsonc = path.join(directory.path, Global.configNames[1])
  const contents = JSON.stringify({ plugin: [["legacy-package@1.0.0", { legacy: true }]] })
  await Bun.write(legacy, contents)
  expect(await resolveConfigPath(directory.path, true)).toBe(legacy)
  expect(await writePluginConfig(legacy, "legacy-package")).toEqual({ type: "configured" })

  await Bun.write(json, JSON.stringify({ plugins: [{ package: "existing-package@beta" }] }))
  await Bun.write(jsonc, "{}\n")
  const target = await resolveConfigPath(directory.path, true)
  expect(target).toBe(jsonc)
  expect(await writePluginConfig(target, "legacy-package")).toEqual({ type: "configured" })
  expect(await writePluginConfig(target, "legacy-package@1.0.0")).toEqual({ type: "configured" })
  expect(await writePluginConfig(target, "existing-package")).toEqual({ type: "configured" })
  expect(await writePluginConfig(target, "new-package")).toEqual({ type: "added", file: target })
  expect(await Bun.file(target).json()).toEqual({ plugins: ["new-package"] })
  expect(await Bun.file(legacy).text()).toBe(contents)
})

test("plugin add replaces a version in the original global declaration without changing its options", async () => {
  await using directory = await tmpdir()
  const legacy = path.join(directory.path, "config.json")
  const json = path.join(directory.path, "jollicode.json")
  const target = path.join(directory.path, "jollicode.jsonc")
  const old = '{"plugin":[["legacy-package@1.0.0",{"keep":true}]]}\n'
  const modern =
    '{\n  "plugins": [\n    // Keep the options\n    {"package":"@fixture/plugin@beta","options":{"enabled":true}},\n    "@fixture/plugin@github:fixture/plugin",\n    "plain@1.0.0"\n  ]\n}\n'
  await Promise.all([Bun.write(legacy, old), Bun.write(json, modern), Bun.write(target, "{}\n")])

  expect(await writePluginConfig(target, "legacy-package@2.0.0")).toEqual({ type: "updated", file: legacy })
  expect(await writePluginConfig(target, "@fixture/plugin@2.0.0")).toEqual({ type: "updated", file: json })
  expect(await writePluginConfig(target, "plain@2.0.0")).toEqual({ type: "updated", file: json })
  expect(await Bun.file(legacy).text()).toBe(old.replace("1.0.0", "2.0.0"))
  expect(await Bun.file(json).text()).toBe(modern.replace("@beta", "@2.0.0").replace("plain@1.0.0", "plain@2.0.0"))
  expect(await Bun.file(target).text()).toBe("{}\n")
})

test("plugin add rejects an ambiguous version change without writing any global file", async () => {
  await using directory = await tmpdir()
  const legacy = path.join(directory.path, "config.json")
  const target = path.join(directory.path, "jollicode.jsonc")
  const old = '{"plugin":["foo@1.0.0"]}\n'
  const current = '{"plugins":["foo@2.0.0"]}\n'
  await Promise.all([Bun.write(legacy, old), Bun.write(target, current)])

  expect(await writePluginConfig(target, "foo@2.0.0")).toEqual({ type: "configured" })
  await expect(writePluginConfig(target, "foo@3.0.0")).rejects.toThrow('Multiple declarations match "foo@3.0.0"')
  expect(await Bun.file(legacy).text()).toBe(old)
  expect(await Bun.file(target).text()).toBe(current)
})
