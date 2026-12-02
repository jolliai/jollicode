import { expect, test } from "bun:test"
import { App } from "@opencode/core/app"
import { Brand } from "@opencode/util/brand"

test("formats app metadata as a user agent", () => {
  expect(App.useragent(App.make({ name: "sdk", version: "1.2.3", channel: "beta" }))).toBe(
    `${Brand.bin}/beta/1.2.3/sdk`,
  )
})
