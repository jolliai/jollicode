import { expect, test } from "bun:test"
import { decide, type LocalService } from "../src/service-probe"
import { ServiceManagedError } from "../src/service"

const protocolError =
  "Background service uses an incompatible health protocol. Update this client or explicitly restart the service."

function service(input: Pick<LocalService, "state" | "compatible" | "version">, managed?: true) {
  return {
    info: { url: "http://127.0.0.1:4096", pid: 4242, version: input.version, managed },
    endpoint: { url: "http://127.0.0.1:4096" },
    ...input,
  } satisfies LocalService
}

test("a missing health endpoint fails unless the caller requires a different version", () => {
  const missing = service({ version: "2.0.0", state: "ready", compatible: false })
  expect(decide(missing, {})).toEqual({ _tag: "fail", error: new Error(protocolError) })
  expect(decide(missing, { version: "2.0.0" })).toEqual({ _tag: "fail", error: new Error(protocolError) })
  expect(decide(missing, { version: (version) => version.startsWith("2.") })).toEqual({
    _tag: "fail",
    error: new Error(protocolError),
  })
  expect(decide(missing, { version: "3.0.0" })).toEqual({ _tag: "replace", pty: "handoff" })
  expect(decide(service({ state: "ready", compatible: false }), { version: "3.0.0" })).toEqual({
    _tag: "replace",
    pty: "handoff",
  })
})

test("a compatible service is reused when ready, awaited while starting, and fails when it failed", () => {
  expect(decide(service({ version: "2.0.0", state: "ready", compatible: true }), {})).toEqual({ _tag: "reuse" })
  expect(decide(service({ version: "2.0.0", state: "waiting", compatible: true }), { version: "2.0.0" })).toEqual({
    _tag: "wait",
  })
  expect(decide(service({ version: "2.0.0", state: "failed", compatible: true }), {})).toEqual({
    _tag: "fail",
    error: new Error("Background service failed to start"),
  })
})

test("a version mismatch replaces the service, handing off terminals only when it is ready", () => {
  expect(decide(service({ version: "1.0.0", state: "ready", compatible: true }), { version: "2.0.0" })).toEqual({
    _tag: "replace",
    pty: "handoff",
  })
  expect(decide(service({ version: "1.0.0", state: "waiting", compatible: true }), { version: "2.0.0" })).toEqual({
    _tag: "replace",
    pty: "clear",
  })
  expect(decide(service({ version: "1.0.0", state: "failed", compatible: true }), { version: "2.0.0" })).toEqual({
    _tag: "replace",
    pty: "clear",
  })
})

test("neither a managed launcher nor an ordinary client replaces the other's service", () => {
  const refused = (input: LocalService, managed: boolean) => {
    const decision = decide(input, { version: "2.0.0", managed })
    return decision._tag === "fail" && decision.error instanceof ServiceManagedError
      ? decision.error.managed
      : undefined
  }
  // An ordinary client of another version leaves a managed service running.
  expect(refused(service({ version: "1.0.0", state: "ready", compatible: true }, true), false)).toBe(true)
  // A managed launcher leaves an unmanaged service running, even one still starting or on an old health protocol.
  expect(refused(service({ version: "1.0.0", state: "ready", compatible: true }), true)).toBe(false)
  expect(refused(service({ version: "1.0.0", state: "waiting", compatible: true }), true)).toBe(false)
  expect(refused(service({ version: "1.0.0", state: "ready", compatible: false }), true)).toBe(false)
  // Each still replaces an outdated service of its own kind.
  expect(
    decide(service({ version: "1.0.0", state: "ready", compatible: true }, true), { version: "2.0.0", managed: true }),
  ).toEqual({ _tag: "replace", pty: "handoff" })
  expect(decide(service({ version: "1.0.0", state: "ready", compatible: true }), { version: "2.0.0" })).toEqual({
    _tag: "replace",
    pty: "handoff",
  })
})
