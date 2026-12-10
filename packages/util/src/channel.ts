/** Classify the original build channel before any UI mapping. Unknown channels stay strict. */
export function allowsDeveloperOverrides(channel: string) {
  return channel === "local" || channel === "dev"
}

/** Channels sharing the default database must also share service election and its port. */
export function sharesDefaultDatabase(channel: string) {
  return ["latest", "prod", "dev", "beta", "next"].includes(channel)
}
