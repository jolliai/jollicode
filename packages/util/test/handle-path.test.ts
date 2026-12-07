import { expect, test } from "bun:test"
import { open, realpath } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { HandlePaths } from "../src/handle-path.js"

test("resolves an open file and rejects closed verifiers with the default host error", async () => {
  const target = await realpath(fileURLToPath(import.meta.url))
  const file = await open(target, "r")
  const verifier = HandlePaths.createHandlePath()
  try {
    expect(await verifier.path(file.fd)).toBe(target)
    await verifier.close()
    await expect(verifier.path(file.fd)).rejects.toThrow("The opened file's path could not be verified.")
  } finally {
    await verifier.close()
    await file.close()
  }
})

test("uses the caller's unavailable policy", async () => {
  const unavailable = new Error("caller-owned handle verification failure")
  const verifier = HandlePaths.createHandlePath({
    unavailable: () => {
      throw unavailable
    },
  })
  await verifier.close()
  await expect(verifier.path(-1)).rejects.toBe(unavailable)
})
