import { describe, expect, test } from "bun:test"
import { Predicate } from "effect"
import { atLeast, keptStages, serviceVersion, shouldRetryEnsure } from "./cli-version"

describe("cli-version", () => {
  test.each([
    { channel: "beta" as const, isolated: true, mode: "initial" as const, version: "0.0.0-beta-2", expected: "0.0.0-beta-2" },
    { channel: "prod" as const, isolated: false, mode: "initial" as const, version: "2.0.32", expected: "2.0.32" },
  ])("serviceVersion($channel, isolated=$isolated) -> $expected", (input) => {
    expect(serviceVersion(input)).toBe(input.expected)
  })

  // JOLLI: an older service lacks the Jolli endpoints and the release lock; beta and every reconnect replace it.
  test.each([
    { channel: "beta" as const, mode: "initial" as const },
    { channel: "beta" as const, mode: "reconnect" as const },
    { channel: "prod" as const, mode: "reconnect" as const },
  ])("serviceVersion($channel, $mode) accepts the bundled version or a later one", (input) => {
    const accepts = serviceVersion({ ...input, version: "2.5.0" })

    expect(Predicate.isFunction(accepts)).toBe(true)
    expect(Predicate.isFunction(accepts) && ["2.4.9", "2.5.0-beta-3", "2.5.0", "2.6.0"].map(accepts)).toEqual([
      false,
      false,
      true,
      true,
    ])
  })

  test.each([
    // A preview build's version cannot be ordered against releases or other previews: only itself passes.
    { running: "2.4.3", minimum: "0.0.0-beta-123", expected: false },
    { running: "0.0.0-beta-124", minimum: "0.0.0-beta-123", expected: true },
    { running: "0.0.0-beta-124.2", minimum: "0.0.0-beta-124", expected: true },
    { running: "0.0.0-beta-122", minimum: "0.0.0-beta-123", expected: false },
    { running: "0.0.0-dev-500", minimum: "0.0.0-beta-123", expected: false },
    { running: "0.0.0-jolli-app-9", minimum: "0.0.0-jolli-app-8", expected: true },
    { running: "0.0.0-beta-123", minimum: "0.0.0-beta-123", expected: true },
    { running: "2.5.0", minimum: "2.5.0-beta.1", expected: true },
    { running: "2.4.9", minimum: "2.5.0-beta.1", expected: false },
    { running: "v2.5.1", minimum: "2.5.0", expected: true },
    { running: "local", minimum: "2.5.0", expected: true },
  ])("atLeast($running, $minimum) -> $expected", (input) => {
    expect(atLeast(input.running, input.minimum)).toBe(input.expected)
  })

  test.each([
    { bundled: "0.0.0-beta-2", running: "0.0.0-beta-1", expected: ["0.0.0-beta-2-arm64", "0.0.0-beta-1-arm64"] },
    { bundled: "0.0.0-beta-2", running: "0.0.0-beta-2", expected: ["0.0.0-beta-2-arm64"] },
    { bundled: "2.0.32", running: undefined, expected: ["2.0.32-arm64"] },
  ])("keptStages($bundled, $running)", (input) => {
    expect(keptStages(input.bundled, input.running, "arm64")).toEqual(input.expected)
  })

  test.each([
    { version: undefined, message: "Background service failed to start", expected: true },
    { version: undefined, message: "Timed out waiting for the background service to start", expected: true },
    {
      version: undefined,
      message: "Background service uses an incompatible health protocol. Update this client or explicitly restart the service.",
      expected: false,
    },
    { version: "2.0.32", message: "Background service failed to start", expected: false },
    { version: () => true, message: "Background service failed to start", expected: true },
  ])("shouldRetryEnsure($version, $message) -> $expected", (input) => {
    expect(shouldRetryEnsure(input.version, input.message)).toBe(input.expected)
  })
})
