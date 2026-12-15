import { expect, test } from "bun:test"
import { GatewayPin } from "../src/gateway-pin.js"

test("normalizes a valid pin to its origin and path without a trailing slash", () => {
  for (const [value, pin] of [
    ["https://gw.example", "https://gw.example"],
    ["https://gw.example/", "https://gw.example"],
    ["https://GW.example/api//", "https://gw.example/api"],
    ["http://127.0.0.1:8787", "http://127.0.0.1:8787"],
    ["https://gw.example:443/t/tenant", "https://gw.example/t/tenant"],
  ])
    expect(GatewayPin.parse(value)).toBe(pin)
})

test("rejects a pin with credentials, a query or fragment even when empty, whitespace, or another scheme", () => {
  for (const value of [
    "https://gw.example/?",
    "https://gw.example/?t=1",
    "https://gw.example/#",
    "https://gw.example/#x",
    " https://gw.example",
    "https://gw.example\n",
    "https://gw.example/a b",
    "https://gw.example\\api",
    "https://user:pw@gw.example",
    "https://user@gw.example",
    "ftp://gw.example",
    "gw.example",
  ])
    expect(GatewayPin.parse(value)).toBeUndefined()
})

test("tells an unset pin from an invalid one, without naming the value", () => {
  expect(GatewayPin.strict(undefined, "PIN")).toBeUndefined()
  expect(GatewayPin.strict("", "PIN")).toBeInstanceOf(Error)
  expect(GatewayPin.strict("https://gw.example/", "PIN")).toBe("https://gw.example")
  const invalid = GatewayPin.strict("https://gw.example/t/secret?", "PIN")
  expect(invalid).toBeInstanceOf(Error)
  expect(String(invalid)).toBe("Error: PIN must be an http(s) URL without credentials, query, fragment or whitespace")
})
