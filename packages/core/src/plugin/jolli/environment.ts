export * as JolliEnvironment from "./environment.js"
export { allowsDeveloperOverrides } from "@opencode/util/channel"

import { Brand } from "@opencode/util/brand"
import { jolliAuthOrigin } from "@opencode/jolli/origin"

type Environment = Readonly<Record<string, string | undefined>>

/** The environment variables only a developer sets: a credential, its gateway, and another Jolli origin. */
export const developerKeys = [`${Brand.envPrefix}JOLLI_TOKEN`, `${Brand.envPrefix}JOLLI_BASE_URL`, "JOLLI_URL"]

/** Removes the developer overrides from `environment`, as a release build must; returns the keys it removed. */
export function dropDeveloperOverrides(environment: Record<string, string | undefined>) {
  const present = developerKeys.filter((key) => environment[key] !== undefined)

  present.forEach((key) => delete environment[key])

  return present
}

export function authOrigin(environment: Environment) {
  return jolliAuthOrigin(environment.JOLLI_URL)
}

/** The host may supply a developer credential using the canonical namespace. */
export function developerCredential(environment: Environment) {
  const token = environment[`${Brand.envPrefix}JOLLI_TOKEN`]?.trim()
  if (!token) return undefined
  const baseUrl = environment[`${Brand.envPrefix}JOLLI_BASE_URL`]?.trim()
  return { token, baseUrl: baseUrl || undefined }
}
