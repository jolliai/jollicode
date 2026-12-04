import { expect, test } from "bun:test"
import { Credential } from "@opencode/schema/credential"
import { JolliCourseOwner } from "@opencode/core/plugin/jolli/course-owner"
import type { AccountIdentity } from "@opencode/core/plugin/jolli/gateway-auth"

const identity: AccountIdentity = {
  cacheIdentity: "first-sign-in",
  generation: "first-generation",
  deployment: "https://auth.jolli.ai",
  tenant: "https://school.jolli.ai",
  subject: "student-a",
  connection: { type: "credential", id: Credential.ID.make("cred_test"), label: "Student", method: "oauth" },
  source: "stored",
}

test("the same student owns their course Sessions after signing out and back in", () => {
  // A fresh sign-in gets a new cache identity and generation; the subject stays.
  const again = { ...identity, cacheIdentity: "second-sign-in", generation: "second-generation" }
  expect(JolliCourseOwner.fingerprint(again)).toBe(JolliCourseOwner.fingerprint(identity))
})

test("another account never owns a student's course Sessions", () => {
  const owner = JolliCourseOwner.fingerprint(identity)
  expect(JolliCourseOwner.fingerprint({ ...identity, subject: "student-b" })).not.toBe(owner)
  expect(JolliCourseOwner.fingerprint({ ...identity, tenant: "https://other.jolli.ai" })).not.toBe(owner)
  expect(JolliCourseOwner.fingerprint({ ...identity, deployment: "https://auth.other.ai" })).not.toBe(owner)
  expect(JolliCourseOwner.fingerprint({ ...identity, source: "environment" })).not.toBe(owner)
})

test("without a subject only the same sign-in owns the Sessions", () => {
  const anonymous = { ...identity, subject: undefined }
  expect(JolliCourseOwner.fingerprint({ ...anonymous, cacheIdentity: "second-sign-in" })).not.toBe(
    JolliCourseOwner.fingerprint(anonymous),
  )
})
