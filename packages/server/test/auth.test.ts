import { expect, test } from "bun:test"
import { ServerAuth } from "@opencode/server/auth"
import { InteractivePrompt } from "@opencode/server/interactive-prompt"
import { Option, Redacted } from "effect"

test("accepts v2 and Jolli usernames only with the server password", () => {
  const config = { password: Option.some("secret"), username: "opencode" }
  for (const username of ["opencode", "jolli"]) {
    expect(ServerAuth.authorized({ username, password: Redacted.make("secret") }, config)).toBe(true)
    expect(ServerAuth.authorized({ username, password: Redacted.make("wrong") }, config)).toBe(false)
  }
  expect(ServerAuth.authorized({ username: "custom", password: Redacted.make("secret") }, config)).toBe(false)
})

test("session tokens expire, resist tampering, and are revoked by changing the password", () => {
  const config = { password: Option.some("secret"), username: "opencode" }
  const now = Date.now()
  const token = ServerAuth.issueSession(config, now)
  if (!token) throw new Error("Expected a session token")
  expect(ServerAuth.verifySession(token, config, now)).toBe(true)
  expect(ServerAuth.authorized({ username: "opencode", password: Redacted.make(token) }, config)).toBe(true)
  expect(ServerAuth.authorized({ username: "jolli", password: Redacted.make(token) }, config)).toBe(true)
  expect(ServerAuth.verifySession(token, config, now + ServerAuth.SESSION_TTL_SECONDS * 1000)).toBe(false)
  expect(ServerAuth.verifySession(`${token}x`, config, now)).toBe(false)
  const parts = token.split(".")
  expect(ServerAuth.verifySession(`${Number(parts[0]) + 1}.${parts[1]}`, config, now)).toBe(false)
  expect(ServerAuth.verifySession(token, { ...config, password: Option.some("rotated") }, now)).toBe(false)
  expect(ServerAuth.issueSession({ ...config, password: Option.none() })).toBeUndefined()
})

test("a standalone prompt proof covers its Session and exact UTF-8 payload", () => {
  const key = Redacted.make("interactive-key")
  const encode = (body: string) => new TextEncoder().encode(body)
  const path = "/api/session/ses_course/prompt"
  const body = JSON.stringify({ id: "msg_student", text: "课上 café", delivery: "steer" })
  const proof = InteractivePrompt.sign(key, path, body)

  expect(InteractivePrompt.verify(key, path, encode(body), proof)).toBe(true)
  expect(InteractivePrompt.verify(key, "/api/session/ses_other/prompt", encode(body), proof)).toBe(false)
  expect(InteractivePrompt.verify(key, path, encode(body.replace("steer", "queue")), proof)).toBe(false)
  expect(InteractivePrompt.verify(Redacted.make("server-password"), path, encode(body), proof)).toBe(false)
})
