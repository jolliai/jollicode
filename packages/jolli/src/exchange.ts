import { Option, Schema } from "effect"

export interface JolliCredentials {
  readonly token: string
  readonly refreshToken?: string
  /** Lifetime in seconds as reported by the gateway. */
  readonly expiresIn?: number
  readonly subject?: string
  readonly email?: string
  readonly baseUrl?: string
}

const optionalField = Schema.optionalKey(Schema.Unknown)
const response = Schema.Struct({
  access_token: optionalField,
  token: optionalField,
  refresh_token: optionalField,
  expires_in: optionalField,
  sub: optionalField,
  email: optionalField,
  baseUrl: optionalField,
})
const decode = Schema.decodeUnknownOption(response)
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined)

/** Read both wire token spellings, tolerating omissions and invalid optional fields independently. */
export function credentialsFrom(payload: unknown): JolliCredentials | undefined {
  const decoded = Option.getOrUndefined(decode(payload))
  if (!decoded) return undefined
  const token = text(decoded.access_token) ?? text(decoded.token)
  if (!token) return undefined

  const refreshToken = text(decoded.refresh_token)
  const expiresIn =
    typeof decoded.expires_in === "number" && Number.isFinite(decoded.expires_in) ? decoded.expires_in : undefined
  const subject = text(decoded.sub)
  const email = text(decoded.email)
  const baseUrl = text(decoded.baseUrl)

  return {
    token,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresIn === undefined ? {} : { expiresIn }),
    ...(subject ? { subject } : {}),
    ...(email ? { email } : {}),
    ...(baseUrl ? { baseUrl: baseUrl.replace(/\/+$/, "") } : {}),
  }
}
