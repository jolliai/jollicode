import { expect, test } from "bun:test"
import {
  allowsDeveloperOverrides,
  authOrigin,
  developerCredential,
  dropDeveloperOverrides,
} from "../../../src/plugin/jolli/environment.js"

test.each([
  { channel: "local", allowed: true },
  { channel: "dev", allowed: true },
  ...["latest", "prod", "beta", "next", "pr", "jolli-release", "detached", "unknown", "", "DEV"].map((channel) => ({
    channel,
    allowed: false,
  })),
])("developer overrides for original channel '$channel': $allowed", ({ channel, allowed }) => {
  expect(allowsDeveloperOverrides(channel)).toBe(allowed)
})

test("the developer credential is accepted only from the canonical namespace", () => {
  expect(developerCredential({ OPENCODE_JOLLI_TOKEN: "legacy" })).toBeUndefined()
  expect(
    developerCredential({
      JOLLICODE_JOLLI_TOKEN: "  fixture-token  ",
      JOLLICODE_JOLLI_BASE_URL: " https://school.jolli.ai ",
      OPENCODE_JOLLI_TOKEN: "legacy",
    }),
  ).toEqual({ token: "fixture-token", baseUrl: "https://school.jolli.ai" })
  expect(
    developerCredential({
      JOLLICODE_JOLLI_TOKEN: "fixture-token",
      OPENCODE_JOLLI_BASE_URL: "https://legacy.jolli.ai",
    }),
  ).toEqual({ token: "fixture-token", baseUrl: undefined })
})

test("the auth origin uses the independent JOLLI_URL contract", () => {
  expect(authOrigin({ JOLLICODE_JOLLI_URL: "https://school.jolli.dev" })).toBe("https://auth.jolli.ai")
  expect(authOrigin({ JOLLI_URL: "https://school.jolli.dev/" })).toBe("https://school.jolli.dev")
})

test("a release build's environment loses only the developer overrides", () => {
  const environment: Record<string, string | undefined> = {
    JOLLICODE_JOLLI_TOKEN: "developer",
    JOLLI_URL: "https://staging.jolli.ai",
    JOLLICODE_CONFIG_DIR: "/kept",
  }

  expect(dropDeveloperOverrides(environment)).toEqual(["JOLLICODE_JOLLI_TOKEN", "JOLLI_URL"])
  expect(environment).toEqual({ JOLLICODE_CONFIG_DIR: "/kept" })
  expect(dropDeveloperOverrides(environment)).toEqual([])
})
