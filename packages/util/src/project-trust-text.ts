export * as ProjectTrustText from "./project-trust-text.js"

/** Control and format characters, and everything that looks blank but is not a plain space. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu

/**
 * Makes text from a project safe to show: nothing in it can move the cursor, hide itself, reorder what follows or push
 * it out of view.
 */
export function printable(text: string) {
  return text
    .replace(UNSEEN, (character) =>
      Array.from({ length: character.length }, (_, index) => character.charCodeAt(index))
        .map((code) => `\\u${code.toString(16).padStart(4, "0")}`)
        .join(""),
    )
    .replace(/ {9,}/g, (spaces) => ` ␣×${spaces.length} `)
}

export function notice(directory: string) {
  return `Project configuration is restricted. Run jollicode trust in ${printable(directory)} to review it.`
}
