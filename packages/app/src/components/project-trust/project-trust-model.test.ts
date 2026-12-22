import { describe, expect, test } from "bun:test"
import type { ProjectTrustInfo } from "@opencode-ai/sdk/v2/client"
import { createProjectTrust, trustActions } from "./project-trust-model"

const directory = "/work/project"

function info(value: Partial<ProjectTrustInfo> = {}): ProjectTrustInfo {
  return {
    available: true,
    active: "restricted",
    state: "restricted",
    declined: false,
    changed: false,
    items: [{ kind: "plugin", path: ".jollicode/plugins/a.ts" }],
    fingerprint: "one",
    ...value,
  }
}

function setup(protocol: "v1" | "v2" = "v1") {
  const requests: { directory: string; answer: (value: unknown) => void; fail: () => void }[] = []
  const listeners: ((event: { name: string; details: { type: string; properties: unknown } }) => void)[] = []
  const trust = createProjectTrust({
    protocol: Promise.resolve(protocol),
    get: (directory) =>
      new Promise((resolve, reject) =>
        requests.push({ directory, answer: resolve, fail: () => reject(new Error("offline")) }),
      ),
    listen: (listener) => listeners.push(listener),
  })
  return {
    trust,
    requests,
    emit: (name: string, type: string, properties: unknown = {}) =>
      listeners.forEach((listener) => listener({ name, details: { type, properties } })),
  }
}

/** Lets the promises that a request waits for settle. */
const settle = () => Bun.sleep(0)

describe("project trust in the app", () => {
  test("keeps the newest answer when an earlier one arrives late", async () => {
    const { trust, requests } = setup()
    trust.watch(directory)
    void trust.refresh(directory)
    await settle()
    requests[1]!.answer(info({ fingerprint: "new" }))
    await settle()
    requests[0]!.answer(info({ fingerprint: "old" }))
    await settle()
    expect(trust.info(directory)?.fingerprint).toBe("new")
  })

  test("replaces an answer as a whole, so nothing of the previous one is left", async () => {
    const { trust, requests } = setup()
    trust.watch(directory)
    await settle()
    requests[0]!.answer(info())
    await settle()
    const shown = trust.info(directory)
    void trust.refresh(directory)
    await settle()
    requests[1]!.answer({ ...info({ items: [] }), fingerprint: undefined })
    await settle()
    expect(trust.info(directory)?.fingerprint).toBeUndefined()
    expect(shown?.fingerprint).toBe("one")
    expect(shown?.items).toHaveLength(1)
  })

  test("says nothing about a server that does not know about trust", async () => {
    const old = setup()
    old.trust.watch(directory)
    await settle()
    old.requests[0]!.answer("<!doctype html>")
    await settle()
    expect(old.trust.status(directory)).toBe("unsupported")
    expect(old.trust.info(directory)).toBeUndefined()

    const next = setup("v2")
    next.trust.watch(directory)
    await settle()
    expect(next.requests).toHaveLength(0)
    expect(next.trust.status(directory)).toBe("unsupported")
  })

  test("keeps the last answer when a request fails", async () => {
    const { trust, requests } = setup()
    trust.watch(directory)
    await settle()
    requests[0]!.fail()
    await settle()
    expect(trust.status(directory)).toBe("failed")
    void trust.refresh(directory)
    await settle()
    requests[1]!.answer(info())
    await settle()
    void trust.refresh(directory)
    await settle()
    requests[2]!.fail()
    await settle()
    expect(trust.status(directory)).toBe("ready")
    expect(trust.info(directory)?.fingerprint).toBe("one")
  })

  test("asks again when the trust or the open project may have changed, for projects on screen", async () => {
    const { trust, requests, emit } = setup()
    const stop = trust.watch(directory)
    const other = trust.watch("/work/other")
    await settle()
    const asked = () => requests.splice(0).map((request) => request.directory)
    expect(asked()).toEqual([directory, "/work/other"])

    // Trust belongs to the repository, so a decision in one folder can matter in another.
    emit("/work/elsewhere", "project.trust.updated")
    await settle()
    expect(asked()).toEqual([directory, "/work/other"])

    emit(directory, "server.instance.disposed")
    emit(directory, "session.idle")
    emit(directory, "message.updated")
    await settle()
    expect(asked()).toEqual([directory, directory])

    other()
    emit("global", "server.connected")
    await settle()
    expect(asked()).toEqual([directory])

    stop()
    emit(directory, "server.instance.disposed")
    await settle()
    expect(asked()).toEqual([])
  })

  test("knows a project by any spelling of its path", async () => {
    const { trust, requests, emit } = setup()
    const windows = "C:\\work\\project"
    const stop = trust.watch(windows)
    await settle()
    // The server gets the path as it is.
    expect(requests[0]!.directory).toBe(windows)
    requests[0]!.answer(info())
    await settle()
    expect(trust.info("C:/work/project/")?.fingerprint).toBe("one")
    expect(trust.ask("C:/work/project")).toBe(true)
    expect(trust.ask(windows)).toBe(false)

    emit("C:/work/project", "project.preparing", { directory: "C:/work/project", step: "checking" })
    expect(trust.preparing(windows)).toBe("checking")
    emit("C:/work/project", "session.idle")
    await settle()
    expect(requests[1]!.directory).toBe(windows)
    stop()
    emit(windows, "session.idle")
    await settle()
    expect(requests).toHaveLength(2)
  })

  test("tells what a slow project is waiting for", () => {
    const { trust, emit } = setup()
    trust.watch(directory)
    emit(directory, "project.preparing", { directory, step: "installing" })
    expect(trust.preparing(directory)).toBe("installing")
    expect(trust.preparing("/work/other")).toBeUndefined()
    emit(directory, "project.preparing", { directory, step: "done" })
    expect(trust.preparing(directory)).toBeUndefined()

    emit(directory, "project.preparing", { directory, step: "checking" })
    // The end of it may have been missed while the connection was gone.
    emit("global", "server.connected")
    expect(trust.preparing(directory)).toBeUndefined()
  })
})

describe("asking about a project", () => {
  test("asks once each time the project is loaded, also after its page was closed", async () => {
    const { trust, requests, emit } = setup()
    const stop = trust.watch(directory)
    await settle()
    expect(trust.ask(directory)).toBe(false)
    requests[0]!.answer(info())
    await settle()
    expect(trust.ask(directory)).toBe(true)
    expect(trust.ask(directory)).toBe(false)

    stop()
    emit(directory, "server.instance.disposed")
    // The answer from before the project was opened again must not use up the question.
    expect(trust.ask(directory)).toBe(false)
    trust.watch(directory)
    await settle()
    requests[1]!.answer(info({ fingerprint: "two" }))
    await settle()
    expect(trust.ask(directory)).toBe(true)
  })

  test("does not ask again about content the user closed the question for", async () => {
    const { trust, requests, emit } = setup()
    trust.watch(directory)
    await settle()
    requests[0]!.answer(info())
    await settle()
    expect(trust.ask(directory)).toBe(true)
    trust.dismissed(directory)
    emit(directory, "server.instance.disposed")
    await settle()
    requests[1]!.answer(info())
    await settle()
    expect(trust.ask(directory)).toBe(false)
  })

  test("asks again when something else took the place of the question", async () => {
    const { trust, requests } = setup()
    trust.watch(directory)
    await settle()
    requests[0]!.answer(info())
    await settle()
    expect(trust.ask(directory)).toBe(true)
    trust.replaced(directory)
    expect(trust.ask(directory)).toBe(true)
  })

  test("does not ask where the user said no", async () => {
    const { trust, requests } = setup()
    trust.watch(directory)
    await settle()
    requests[0]!.answer(info({ declined: true }))
    await settle()
    expect(trust.ask(directory)).toBe(false)
  })
})

test("the first action never runs anything", () => {
  expect(trustActions("question")).toEqual(["decline", "trust"])
  expect(trustActions("pending")).toEqual(["close", "reopen"])
  expect(trustActions("reopen")).toEqual(["close", "reopen"])
  expect(trustActions("trusted")).toEqual(["close", "revoke"])
  expect(trustActions("plain")).toEqual(["close"])
  expect(trustActions("problem")).toEqual(["close"])
  expect(trustActions("unavailable")).toEqual(["close"])
})
