import { expect, test } from "bun:test"
import { ServiceVersion } from "./service-version.js"

test.each([
  { running: "0.0.7", minimum: "0.0.6", accepted: true, replace: false },
  { running: "0.0.5", minimum: "0.0.6", accepted: false, replace: true },
  { running: "0.0.6", minimum: "0.0.6", accepted: true, replace: true },
  { running: "0.1.0", minimum: "0.0.6", accepted: false, replace: false },
  { running: "3.0.0", minimum: "2.5.0", accepted: false, replace: false },
  { running: "2.6.0", minimum: "2.5.0", accepted: false, replace: false },
  { running: "2.4.9", minimum: "2.5.0", accepted: false, replace: true },
  { running: "2.5.1+build.2", minimum: "v2.5.0", accepted: true, replace: false },
  { running: "2.5.0-beta.10", minimum: "2.5.0-beta.2", accepted: true, replace: false },
  { running: "2.5.0-beta.2", minimum: "2.5.0-beta.10", accepted: false, replace: true },
  { running: "2.5.0-beta.1", minimum: "2.5.0", accepted: false, replace: true },
  { running: "2.5.0", minimum: "2.5.0-beta.1", accepted: true, replace: false },
  { running: "2.5.1-beta.1", minimum: "2.5.0", accepted: false, replace: false },
  { running: "2.5.0-dev.2", minimum: "2.5.0-beta.1", accepted: false, replace: false },
  { running: "0.0.0-beta-124.2", minimum: "0.0.0-beta-124", accepted: true, replace: false },
  { running: "0.0.0-beta-122", minimum: "0.0.0-beta-123", accepted: false, replace: true },
  { running: "0.0.0-dev-500", minimum: "0.0.0-beta-123", accepted: false, replace: false },
  { running: "0.0.0-jolli-release-9", minimum: "0.0.0-jolli-release-8", accepted: true, replace: false },
  { running: "2.5.0", minimum: "0.0.0-beta-123", accepted: false, replace: false },
  { running: "local", minimum: "2.5.0", accepted: false, replace: false },
  { running: "local", minimum: "local", accepted: true, replace: true },
  { running: undefined, minimum: "2.5.0", accepted: false, replace: false },
])("service $running for client $minimum: reuse=$accepted replace=$replace", (input) => {
  const policy = ServiceVersion.requirements(input.minimum)
  expect(input.running === undefined ? false : policy.version(input.running)).toBe(input.accepted)
  expect(policy.allowReplacement(input.running)).toBe(input.replace)
})
