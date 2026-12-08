import { describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import {
  TOOL_ACTIVITY_ACCOUNT_NOTE,
  TOOL_ACTIVITY_NOTICE,
  TOOL_ACTIVITY_NOTICE_VERSION,
} from "@opencode-ai/core/jolli/tool-activity-event"
import {
  noticeBody,
  TOOL_ACTIVITY_NOTICE_ENGLISH,
  TOOL_ACTIVITY_NOTICE_TRANSLATED_VERSION,
} from "./tool-activity-notice-copy"

const KEYS = Object.keys(TOOL_ACTIVITY_NOTICE_ENGLISH) as Array<keyof typeof TOOL_ACTIVITY_NOTICE_ENGLISH>

const locales = readdirSync(import.meta.dir)
  .filter((file) => /^[a-z]{2,3}\.ts$/.test(file) && file !== "en.ts")
  .map((file) => file.slice(0, -3))

describe("tool activity notice translations", () => {
  test("are of the notice version core shows", () => {
    // Fails when core's notice changes: translate every locale again, then move the translated version.
    expect(TOOL_ACTIVITY_NOTICE_TRANSLATED_VERSION).toBe(TOOL_ACTIVITY_NOTICE_VERSION)
  })

  test("were made from these English words", () => {
    // Fails when the English changes without a new notice version: every translation says the old words.
    expect(TOOL_ACTIVITY_NOTICE).toBe(
      "Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages.",
    )
    expect(TOOL_ACTIVITY_ACCOUNT_NOTE).toBe(
      "If your school turns it on, Jolli Code sends your school an activity report for your course sessions. The report includes tool names, times and outcomes. It excludes code, command text, file contents and messages.",
    )
    expect(TOOL_ACTIVITY_NOTICE_ENGLISH["jolli.toolActivity.title"]).toBe("Course activity report")
  })

  test("every locale has its own words for each string, and keeps the product name", async () => {
    expect(locales.length).toBeGreaterThan(60)
    const dicts = await Promise.all(
      locales.map(async (locale) => ({
        locale,
        dict: (await import(`./${locale}.ts`)).dict as Record<string, string>,
      })),
    )
    const named = ["jolli.toolActivity.notice", "jolli.toolActivity.accountNote"] as const
    const untranslated = dicts.flatMap((entry) => [
      ...KEYS.filter((key) => !entry.dict[key] || entry.dict[key] === TOOL_ACTIVITY_NOTICE_ENGLISH[key]).map(
        (key) => `${entry.locale} ${key}`,
      ),
      ...named
        .filter((key) => !entry.dict[key]?.includes("Jolli Code"))
        .map((key) => `${entry.locale} ${key} without Jolli Code`),
    ])
    expect(untranslated).toEqual([])
  })
})

describe("notice body", () => {
  const translate = () => "translated"

  test("is the translation for the translated version", () => {
    expect(noticeBody({ text: "server", version: TOOL_ACTIVITY_NOTICE_TRANSLATED_VERSION }, translate)).toBe(
      "translated",
    )
  })

  test("is the server's own text for a version not yet translated", () => {
    expect(noticeBody({ text: "server", version: TOOL_ACTIVITY_NOTICE_TRANSLATED_VERSION + 1 }, translate)).toBe(
      "server",
    )
  })
})
