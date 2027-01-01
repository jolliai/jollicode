export * as SessionRemovedMedia from "./removed-media.js"

/** The texts a request carries in place of a file it leaves out. */
export const IMAGE_REMOVED =
  "[This image was removed to reduce the request size and is no longer visible. Do not make claims about its contents from memory. If needed, retrieve it again with an available tool or ask the user to attach it again.]"

export const unsupported = (file: string, type: string) =>
  `ERROR: Cannot read ${file} (this model does not support ${type} input). Inform the user.`

/** A ref whose blob is gone reads as this text, so clients and the model never see a bare ref. */
export const unavailable = (mime: string, name?: string) =>
  `[media unavailable: ${name === undefined ? mime : `${name} (${mime})`}]`

/** An earlier request, or an earlier model of the session, may still have shown the file. */
export const isRemoved = (text: string) =>
  text === IMAGE_REMOVED ||
  /^\[media unavailable: .+\]$/s.test(text) ||
  /^ERROR: Cannot read .+ \(this model does not support .+ input\)\. Inform the user\.$/s.test(text)
