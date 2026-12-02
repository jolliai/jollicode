import { expect, test } from "bun:test"
import { authOrigin, developerCredential } from "../../../src/plugin/jolli/environment.js"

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
