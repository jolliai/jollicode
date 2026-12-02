import { expect, test } from "bun:test"
import { credentialsFrom } from "../src/exchange.js"

test("accepts a legacy token and drops unusable optional fields", () => {
  expect(credentialsFrom({ token: "legacy", baseUrl: 1, refresh_token: null, expires_in: "60" })).toEqual({
    token: "legacy",
  })
})

test("prefers the access token and keeps the rotation and identity fields", () => {
  expect(
    credentialsFrom({
      access_token: "access",
      token: "legacy",
      refresh_token: "refresh",
      expires_in: 0,
      sub: "student",
      email: "student@example.invalid",
      baseUrl: "https://school.jolli.ai///",
    }),
  ).toEqual({
    token: "access",
    refreshToken: "refresh",
    expiresIn: 0,
    subject: "student",
    email: "student@example.invalid",
    baseUrl: "https://school.jolli.ai",
  })
})

test("rejects missing tokens and retains a token with an invalid lifetime", () => {
  for (const payload of [null, false, [], {}, { access_token: "" }, { token: 123 }]) {
    expect(credentialsFrom(payload)).toBeUndefined()
  }
  expect(credentialsFrom({ access_token: "access", expires_in: Infinity })).toEqual({ token: "access" })
})
