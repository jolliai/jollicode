import { describe, expect, test } from "bun:test"
import { authorization, ready } from "./sidecar-credentials"

const sidecar = { url: "http://127.0.0.1:4096", password: "secret" }

const expected = `Basic ${Buffer.from("opencode:secret").toString("base64")}`

describe("sidecar authorization", () => {
  test("adds the Basic credential only for the sidecar origin", () => {
    expect(authorization(sidecar, "http://127.0.0.1:4096/api/session?limit=1")).toBe(expected)
    expect(authorization(sidecar, "http://127.0.0.1:4097/api/session")).toBeUndefined()
    expect(authorization(sidecar, "http://localhost:4096/api/session")).toBeUndefined()
    expect(authorization(sidecar, "https://127.0.0.1:4096/api/session")).toBeUndefined()
    expect(authorization(sidecar, "not a url")).toBeUndefined()
    expect(authorization(undefined, "http://127.0.0.1:4096/api/session")).toBeUndefined()
    expect(authorization({ url: sidecar.url, password: null }, "http://127.0.0.1:4096/api/session")).toBeUndefined()
  })

  test("hands the renderer the origin and capability without local credentials", () => {
    expect(ready(sidecar)).toEqual({ url: sidecar.url })
    expect(ready({ ...sidecar, interactionSocket: "/tmp/private/interactive.sock" })).toEqual({
      url: sidecar.url,
      localInteraction: true,
    })
    expect(ready({ ...sidecar, interactionWindows: { port: 4097, sealedKey: "sealed" } })).toEqual({
      url: sidecar.url,
      localInteraction: true,
    })
  })
})
