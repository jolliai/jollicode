import { expect, test } from "bun:test"
import { Brand } from "@opencode/util/brand"
import { BrandEnv } from "@opencode/util/brand-env"
import { Effect, Redacted } from "effect"
import { ServiceDefaults } from "../../client/src/service-probe"
import { Env } from "../src/env"

test("client service defaults match the CLI brand", () => {
  expect(ServiceDefaults).toEqual({ executable: Brand.bin, username: Brand.authUsername })
})

test("only missing branded values fall back to the upstream alias", () => {
  expect(BrandEnv.get("CLIENT", { OPENCODE_CLIENT: "legacy" })).toBe("legacy")
  expect(BrandEnv.get("CLIENT", { JOLLICODE_CLIENT: "", OPENCODE_CLIENT: "legacy" })).toBe("")
  expect(
    BrandEnv.get("DISABLE_CHANNEL_DB", { JOLLICODE_DISABLE_CHANNEL_DB: "false", OPENCODE_DISABLE_CHANNEL_DB: "1" }),
  ).toBe("false")
})

test("database and config paths require an explicit Jolli override", () => {
  expect(BrandEnv.get("DB", { OPENCODE_DB: "upstream.db" })).toBeUndefined()
  expect(BrandEnv.get("DB", { JOLLICODE_DB: "jolli.db", OPENCODE_DB: "upstream.db" })).toBe("jolli.db")
  expect(BrandEnv.get("CONFIG_DIR", { OPENCODE_CONFIG_DIR: "upstream" })).toBeUndefined()
  expect(BrandEnv.get("CONFIG_DIR", { JOLLICODE_CONFIG_DIR: "jolli", OPENCODE_CONFIG_DIR: "upstream" })).toBe("jolli")
})

test("the Jolli watcher alias comes before upstream watcher settings", () => {
  const keys = ["FILEWATCHER_DISABLE", "DISABLE_FILEWATCHER"]
  expect(BrandEnv.get(keys, { JOLLICODE_DISABLE_FILEWATCHER: "", OPENCODE_FILEWATCHER_DISABLE: "1" })).toBe("")
  expect(BrandEnv.get(keys, { JOLLICODE_FILEWATCHER_DISABLE: "1", JOLLICODE_DISABLE_FILEWATCHER: "0" })).toBe("1")
  expect(BrandEnv.get(keys, { OPENCODE_DISABLE_FILEWATCHER: "1" })).toBe("1")
})

test("server password prefers the canonical and legacy Jolli names before upstream names", async () => {
  const values = {
    JOLLICODE_PASSWORD: "jolli",
    JOLLICODE_SERVER_PASSWORD: "jolli-legacy",
    OPENCODE_PASSWORD: "upstream",
    OPENCODE_SERVER_PASSWORD: "upstream-legacy",
  }
  const password = (source: Record<string, string>) =>
    Effect.runPromise(Env.password(source).pipe(Effect.map((setting) => setting && Redacted.value(setting))))
  expect(await password(values)).toBe("jolli")
  await expect(password({ ...values, JOLLICODE_PASSWORD: "" })).rejects.toThrow("JOLLICODE_PASSWORD is empty")
  expect(
    await password({
      JOLLICODE_SERVER_PASSWORD: values.JOLLICODE_SERVER_PASSWORD,
      OPENCODE_PASSWORD: values.OPENCODE_PASSWORD,
    }),
  ).toBe("jolli-legacy")
  expect(await password({ OPENCODE_SERVER_PASSWORD: values.OPENCODE_SERVER_PASSWORD })).toBe("upstream-legacy")
  await expect(password({ OPENCODE_SERVER_PASSWORD: "" })).rejects.toThrow("OPENCODE_SERVER_PASSWORD is empty")
  expect(await password({})).toBeUndefined()
})

test("session environment omits passwords and authentication and config payloads", () => {
  expect(
    Env.session({
      OPENCODE_PASSWORD: "placeholder",
      OPENCODE_SERVER_PASSWORD: "placeholder",
      JOLLICODE_PASSWORD: "placeholder",
      JOLLICODE_SERVER_PASSWORD: "placeholder",
      JOLLICODE_AUTH_CONTENT: "placeholder",
      OPENCODE_CONFIG_CONTENT: "placeholder",
      JOLLICODE_CLI_CONFIG_CONTENT: "placeholder",
      JOLLICODE_JOLLI_TOKEN: "placeholder",
      OPENCODE_JOLLI_TOKEN: "placeholder",
      JOLLICODE_EDITOR_AUTH_TOKEN: "placeholder",
      OPENCODE_SESSION_ENV_TEST: "included",
    }),
  ).toEqual({ OPENCODE_SESSION_ENV_TEST: "included" })
})
