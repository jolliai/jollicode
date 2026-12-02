import { describe, expect, test } from "bun:test"
import { isJolliOriginAllowed, jolliAuthOrigin, parseJolliUrl } from "../src/origin.js"

describe("jolliAuthOrigin", () => {
  test("defaults to the auth hub and honours JOLLI_URL", () => {
    expect(jolliAuthOrigin()).toBe("https://auth.jolli.ai")

    expect(jolliAuthOrigin("https://dev.jolli-local.me/")).toBe("https://dev.jolli-local.me")
  })

  test("refuses an origin outside the allowlist", () => {
    expect(() => jolliAuthOrigin("https://evil.com")).toThrow(/not an allowed Jolli origin/)
  })

  test("keeps only the scheme, host and port from the configured URL", () => {
    expect(jolliAuthOrigin(" https://user:password@dev.jolli-local.me:8443/path?key=value#fragment ")).toBe(
      "https://dev.jolli-local.me:8443",
    )
  })

  test("refuses plain http and look-alike hosts", () => {
    expect(isJolliOriginAllowed("http://auth.jolli.ai")).toBe(false)
    expect(isJolliOriginAllowed("https://jolli.ai.evil.com")).toBe(false)
    expect(isJolliOriginAllowed("not a url")).toBe(false)
    expect(isJolliOriginAllowed("https://auth.jolli.ai")).toBe(true)
  })

  test("splits a path-based tenant from its origin", () => {
    expect(parseJolliUrl("https://jolli-local.me/dev")).toMatchObject({
      origin: "https://jolli-local.me",
      tenantSlug: "dev",
    })
    expect(parseJolliUrl("https://acme.jolli.ai").origin).toBe("https://acme.jolli.ai")
    expect(parseJolliUrl("https://acme.jolli.ai").tenantSlug).toBeUndefined()
  })
})
