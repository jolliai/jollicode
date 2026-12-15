import { describe, expect, test } from "bun:test"
import { DesktopGatewayPin } from "./gateway-pin"

// JOLLI (D2): the Desktop build's gateway pin reaches the background service only as its startup argument.
describe("Desktop gateway pin", () => {
  test("hands a valid build pin to the service it starts", () => {
    expect(DesktopGatewayPin.serviceArguments("https://gateway.example/api/")).toEqual([
      "--jolli-gateway",
      "https://gateway.example/api",
    ])
    expect(DesktopGatewayPin.serviceArguments("http://127.0.0.1:8787")).toEqual([
      "--jolli-gateway",
      "http://127.0.0.1:8787",
    ])
  })

  test("passes no pin when the build has none or an invalid one", () => {
    for (const pin of [
      undefined,
      "",
      "ftp://gateway.example",
      "https://user:pw@gateway.example",
      "https://g.example/?t=1",
      "https://g.example/#x",
    ])
      expect(DesktopGatewayPin.serviceArguments(pin)).toEqual([])
  })

  test("scrubs inherited gateway and managed launcher variables so a shell cannot supply them", () => {
    const env: NodeJS.ProcessEnv = {
      JOLLICODE_GATEWAY_URL: "https://shell.example",
      OPENCODE_GATEWAY_URL: "https://shell.example",
      JOLLICODE_MANAGED_CLI: "1",
      OPENCODE_MANAGED_CLI: "true",
      PATH: "/usr/bin",
    }

    DesktopGatewayPin.scrubInherited(env)
    expect(env).toEqual({ PATH: "/usr/bin" })
  })
})
