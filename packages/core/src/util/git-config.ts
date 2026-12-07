/** Parse `git config --null --list --show-origin [--show-scope]` without treating newlines in values as records. */
export function parseGitConfig(text: string, scoped = true) {
  const fields = text.split("\0")
  if (fields.at(-1) === "") fields.pop()
  const size = scoped ? 3 : 2
  if (fields.length % size !== 0) throw new Error("Git configuration origins could not be read.")
  return Array.from({ length: fields.length / size }, (_, index) => {
    const offset = index * size
    const entry = fields[offset + size - 1]
    const separator = entry.indexOf("\n")
    return {
      scope: scoped ? fields[offset] : undefined,
      origin: fields[offset + size - 2],
      key: separator === -1 ? entry : entry.slice(0, separator),
      value: separator === -1 ? "" : entry.slice(separator + 1),
      implicit: separator === -1,
    }
  })
}
