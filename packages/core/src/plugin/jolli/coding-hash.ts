import { createHash } from "node:crypto"
import { jolliInputTextHeader } from "@opencode/jolli/coding-headers"

export function jolliInputTextHash(text: string) {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

export function hashedJolliInputTextHeader(texts: readonly string[]) {
  return jolliInputTextHeader(texts, jolliInputTextHash)
}
