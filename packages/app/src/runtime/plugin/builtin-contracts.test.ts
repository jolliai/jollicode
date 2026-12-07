import { expect, test } from "bun:test"
import { builtinItem } from "./builtin-contracts"

const shipped = (plugin: string) => plugin === "jolli"

test("a contract registry answers with the built-in's item and never a plugin bundle's", () => {
  expect(builtinItem([{ plugin: "acme", value: "bundle" }], shipped)).toBeUndefined()
  expect(
    builtinItem(
      [
        { plugin: "acme", value: "bundle" },
        { plugin: "jolli", value: "built-in" },
      ],
      shipped,
    ),
  ).toBe("built-in")
})
