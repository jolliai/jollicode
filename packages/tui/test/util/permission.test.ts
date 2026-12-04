import { expect, test } from "bun:test"
import { permissionPresentation } from "../../src/util/permission"

test("preserves permission roots and self-contained metadata", () => {
  expect(permissionPresentation({ action: "external_directory", resources: ["/*"] }).title).toBe(
    "Access external directory /",
  )
  expect(permissionPresentation({ action: "external_directory", resources: ["C:/*"] }).title).toBe(
    "Access external directory C:/",
  )
  expect(
    permissionPresentation({ action: "webfetch", resources: [], metadata: { url: "https://example.com" } }),
  ).toMatchObject({
    title: "WebFetch https://example.com",
    lines: ["URL: https://example.com"],
  })
  expect(permissionPresentation({ action: "websearch", resources: [], metadata: { query: "releases" } })).toMatchObject(
    {
      title: 'Web Search "releases"',
      lines: ["Query: releases"],
    },
  )
})

test("names a course backup model instead of its key", () => {
  expect(
    permissionPresentation(
      { action: "jolli.model-switch", resources: ["jolli-openai/0b7a"], confirmation: true },
      (value) => value,
      (key) => (key === "jolli-openai/0b7a" ? "GPT Backup" : key),
    ),
  ).toEqual({ icon: "⇄", title: "Switch course model", lines: ["Retry this request with GPT Backup"] })
})
