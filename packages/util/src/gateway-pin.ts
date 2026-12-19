/**
 * JOLLI: the one place a Jolli gateway pin is validated and normalized. A pinned gateway is exempt from the Jolli origin
 * allowlist and receives the student's credential, so it only ever comes from a build (never a runtime environment
 * variable), and it must be a plain http(s) URL without credentials, query, fragment or whitespace. Every check and
 * comparison of a pin goes through this module, and no message names a pin: its path may carry a tenant secret.
 */

const INVALID = "must be an http(s) URL without credentials, query, fragment or whitespace"

/** The normalized pin (origin and path, no trailing slash), or undefined when the value is empty or not a valid pin. */
export function parse(value: string | undefined) {
  if (!value) return undefined
  // Checked on the text itself: `URL` drops an empty `?` or `#`, trims surrounding whitespace and reads `\` as `/`.
  if (/[?#\\\s\u0000-\u001f\u007f]/.test(value)) return undefined
  const url = URL.parse(value)
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) return undefined
  return (url.origin + url.pathname).replace(/\/+$/, "")
}

/**
 * A pin setting: undefined when it is unset, the normalized pin when it is valid, and an error naming `setting` (never
 * the value) when it is not. An invalid pin, the empty string included, is never the same as none; a caller reading an
 * environment variable, where empty conventionally means unset, says so with `|| undefined`.
 */
export function strict(value: string | undefined, setting: string) {
  if (value === undefined) return undefined
  return parse(value) ?? new Error(`${setting} ${INVALID}`)
}

// An object rather than a self-export: Desktop's build config loads this file through Node, which cannot resolve a
// `./gateway-pin.js` specifier to this TypeScript source.
export const GatewayPin = { parse, strict }
