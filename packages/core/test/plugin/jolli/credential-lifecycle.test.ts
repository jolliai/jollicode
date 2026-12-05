import { expect, test } from "bun:test"
import { Credential } from "@opencode/schema/credential"
import { JolliCredentialLifecycle } from "../../../src/plugin/jolli/credential-lifecycle.js"
import type { AccountIdentity } from "../../../src/plugin/jolli/gateway-auth.js"

const identity = {
  source: "stored",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  cacheIdentity: "student-a",
  generation: "generation-a",
  connection: { type: "credential", id: Credential.ID.make("cred_a"), label: "A", method: "oauth" },
} satisfies AccountIdentity

test("a credential lifecycle match includes the account and its current credential", () => {
  expect(JolliCredentialLifecycle.matches(identity, { ...identity })).toBe(true)
  expect(JolliCredentialLifecycle.matches(undefined, undefined)).toBe(false)
  expect(JolliCredentialLifecycle.matches(identity, undefined)).toBe(false)
  Array.of<AccountIdentity>(
    { ...identity, deployment: "https://other.jolli.ai" },
    { ...identity, tenant: "https://other.jolli.ai" },
    { ...identity, cacheIdentity: "student-b" },
    { ...identity, generation: "generation-b" },
    { ...identity, connection: { ...identity.connection, id: Credential.ID.make("cred_b") } },
    { ...identity, source: "environment" },
  ).forEach((other) => expect(JolliCredentialLifecycle.matches(identity, other)).toBe(false))
})
