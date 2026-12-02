/**
 * THE WAYS AN ADDRESS MAY CARRY A SECRET: AS WRITTEN, AND PERCENT-DECODED AS THE SERVER READS IT.
 *
 * ⚠ A PORT OF THE GATEWAY'S DECODING, AND IT MUST DECODE ALIKE. The egress engine looks for a secret
 * in every variant, so a variant one side builds and the other does not is a call the two judge
 * differently.
 *
 * Invalid UTF-8 bytes decode to replacement characters. Neighboring valid bytes still contribute to a match.
 */
export * as JolliEgressText from "./egress-text.js"

const MAX_DECODE_PASSES = 2

/**
 * The address as written plus up to two percent-decoding passes of its path and query (`+` is a
 * space in the query). Duplicates are removed, the raw address is always first.
 */
export function decodedAddressVariants(url: string): ReadonlyArray<string> {
  const queryAt = url.indexOf("?")
  const decoded = Array.from({ length: MAX_DECODE_PASSES }, (_, pass) => pass).reduce(
    (current) => {
      const path = decodeEscapes(current.path)
      const query = current.query === undefined ? undefined : decodeEscapes(current.query.replace(/\+/g, " "))
      return { path, query, variants: [...current.variants, query === undefined ? path : `${path}?${query}`] }
    },
    {
      path: queryAt === -1 ? url : url.slice(0, queryAt),
      query: queryAt === -1 ? undefined : url.slice(queryAt + 1),
      variants: [url],
    },
  )
  return [...new Set(decoded.variants)]
}

/** Decode percent-encoded bytes like a UTF-8 URL consumer, preserving a BOM as text. */
function decodeEscapes(text: string) {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) =>
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      Uint8Array.from(Array.from(run.matchAll(/%([\da-f]{2})/gi), ([, byte]) => parseInt(byte, 16))),
    ),
  )
}
