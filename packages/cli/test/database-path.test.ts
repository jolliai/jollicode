import { expect, test } from "bun:test"
import path from "node:path"
import { ServiceConfig } from "../src/services/service-config"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("mixed build channels share discovery exactly when they share the default database", async () => {
  await using root = await tmpdir()
  const channels = ["latest", "prod", "dev", "beta", "next", "local", "pr", "jolli-release", "detached"]
  const env = isolatedEnv(root.path, {
    JOLLICODE_DB: undefined,
    OPENCODE_DB: undefined,
    JOLLICODE_DISABLE_CHANNEL_DB: undefined,
    OPENCODE_DISABLE_CHANNEL_DB: undefined,
    JOLLICODE_CONFIG_DIR: undefined,
    OPENCODE_CONFIG_DIR: undefined,
  })
  const results = await Promise.all(
    channels.map(async (channel) => {
      const child = Bun.spawn(
        [
          process.execPath,
          "--define",
          `OPENCODE_CHANNEL:${JSON.stringify(channel)}`,
          path.join(import.meta.dir, "../src/index.ts"),
          "debug",
          "paths",
          "db",
        ],
        { env, stdout: "pipe", stderr: "pipe" },
      )
      const [output, error, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect({ code, error }).toEqual({ code: 0, error: "" })
      return {
        channel,
        db: output.trim(),
        service: ServiceConfig.filename(channel),
        port: ServiceConfig.defaultPort(channel),
      }
    }),
  )
  const shared = path.join(root.path, "data", "jollicode", "jollicode.db")
  expect(results.slice(0, 5).map((result) => [result.db, result.service, result.port])).toEqual(
    Array.from({ length: 5 }, () => [shared, "service.json", ServiceConfig.defaultPort("latest")]),
  )
  for (const result of results.slice(5)) {
    expect(result.db).toBe(path.join(root.path, "data", "jollicode", `jollicode-${result.channel}.db`))
    expect(result.service).toBe(`service-${result.channel}.json`)
  }
  expect(await Bun.file(path.join(root.path, "state", "jollicode", "service.json")).exists()).toBe(false)
})
