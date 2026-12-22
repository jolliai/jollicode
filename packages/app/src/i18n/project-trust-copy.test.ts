import { expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { PROJECT_TRUST_ENGLISH } from "./project-trust-copy"

const KEYS = Object.keys(PROJECT_TRUST_ENGLISH) as Array<keyof typeof PROJECT_TRUST_ENGLISH>

/** A user who does not read English has to understand what they agree to, so none of this may stay English. */
const SENTENCES = KEYS.filter((key) => !key.startsWith("trust.kind."))

const locales = readdirSync(import.meta.dir)
  .filter((file) => /^[a-z]{2,3}\.ts$/.test(file) && file !== "en.ts")
  .map((file) => file.slice(0, -3))

test("every locale asks for trust in its own words", async () => {
  expect(locales.length).toBeGreaterThan(60)
  const untranslated = await Promise.all(
    locales.map(async (locale) => {
      const dict = (await import(`./${locale}.ts`)).dict as Record<string, string>
      return [
        ...KEYS.filter((key) => !dict[key]).map((key) => `${locale} ${key} missing`),
        ...SENTENCES.filter((key) => dict[key] === PROJECT_TRUST_ENGLISH[key]).map((key) => `${locale} ${key}`),
        ...KEYS.filter(
          (key) => PROJECT_TRUST_ENGLISH[key].includes("{{file}}") !== !!dict[key]?.includes("{{file}}"),
        ).map((key) => `${locale} ${key} without the file`),
        // The two answers must not be mistaken for each other.
        ...(dict["trust.action.decline"] === dict["trust.action.trust"] ? [`${locale} same answers`] : []),
      ]
    }),
  )
  expect(untranslated.flat()).toEqual([])
})
