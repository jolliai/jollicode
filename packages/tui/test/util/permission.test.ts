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

test("a course's hand-in and submit say who reads them, and that they are final, above what goes in", () => {
  const shown = (action: string, message?: string) =>
    permissionPresentation({ action, resources: ["Lab 4", "“Plan” · 42 messages"], message, confirmation: true })

  expect(shown("jolli_hand_in_chat", "Once handed in, your teacher can read this chat up to here.")).toEqual({
    icon: "↑",
    title: "Hand in chat",
    lines: ["Once handed in, your teacher can read this chat up to here.", "Lab 4", "“Plan” · 42 messages"],
  })
  expect(shown("jolli_submit_task", "Once submitted, this task takes no more chats.").lines[0]).toBe(
    "Once submitted, this task takes no more chats.",
  )
  expect(shown("jolli_submit_task").lines).toEqual(["Lab 4", "“Plan” · 42 messages"])
  expect(shown("jolli_turn_in_assignment", "Check this yourself.")).toMatchObject({
    title: "Turn in assignment",
    lines: ["Check this yourself.", "Lab 4", "“Plan” · 42 messages"],
  })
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

test("shows the approved on-disk path alongside the name requested by read", () => {
  const source = { action: "read", resources: ["notes.txt", ".env"], metadata: { diskPath: "/repo/.env" } }
  expect(permissionPresentation(source, (value) => value.replace("/repo/", "./"))).toMatchObject({
    title: "Read notes.txt",
    lines: ["Path: notes.txt", "On disk: ./.env"],
  })
  expect(permissionPresentation({ ...source, action: "external_directory", resources: ["/repo/*"] }).lines).toEqual([
    "- /repo/*",
    "On disk: /repo/.env",
  ])
})
