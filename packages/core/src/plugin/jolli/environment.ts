import { Brand } from "@opencode/util/brand"
import { jolliAuthOrigin } from "@opencode/jolli/origin"

type Environment = Readonly<Record<string, string | undefined>>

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
