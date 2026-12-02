// A bare registry name matches all its versions, ranges, and tags. Git and file specs match exactly.
const registrySpec = /^((?:@[\w.-]+\/)?[\w.-]+)(?:@[^:/\\@#]*)?$/

export function registryPluginName(entry: unknown) {
  const target = packageSpec(entry)
  return typeof target === "string" ? registrySpec.exec(target)?.[1] : undefined
}

export function matchesPluginSpec(entry: unknown, spec: string) {
  return packageSpec(entry) === spec || registryPluginName(entry) === spec
}

function packageSpec(entry: unknown) {
  return typeof entry === "object" && entry !== null && "package" in entry ? entry.package : entry
}
