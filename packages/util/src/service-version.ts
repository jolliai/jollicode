export * as ServiceVersion from "./service-version.js"

// JOLLI: preview numbers order builds only within the same channel; a release number cannot order against them.
const preview = /^0\.0\.0-(.+)-(\d+(?:\.\d+)?)$/
const release =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/

/** Compare known versions; undefined means the builds cannot safely be ordered. */
export function compare(running: string, minimum: string): number | undefined {
  const left = running.replace(/^v/, "")
  const right = minimum.replace(/^v/, "")
  if (left === right) return 0
  const a = preview.exec(left)
  const b = preview.exec(right)
  if (a || b) {
    if (!a || !b || a[1] !== b[1]) return
    return a[2]!.localeCompare(b[2]!, "en", { numeric: true })
  }
  const x = release.exec(left)
  const y = release.exec(right)
  if (!x || !y) return
  const core = [1, 2, 3].map((index) => Number(x[index]) - Number(y[index])).find((difference) => difference !== 0)
  if (core !== undefined) return core
  if (x[4] === y[4]) return 0
  if (!x[4]) return 1
  if (!y[4]) return -1
  const identifiers = x[4].split(".")
  const required = y[4].split(".")
  for (const [index, part] of identifiers.entries()) {
    const other = required[index]
    if (other === undefined) return 1
    if (part === other) continue
    if (/^\d+$/.test(part) && /^\d+$/.test(other)) return Number(part) - Number(other)
    if (/^\d+$/.test(part)) return -1
    if (/^\d+$/.test(other)) return 1
    return part < other ? -1 : 1
  }
  return -1
}

/** Patch versions share the current service contract; minor/major upgrades require a matching client. */
export function compatible(running: string, minimum: string) {
  const order = compare(running, minimum)
  if (order === undefined || order < 0) return false
  const left = release.exec(running.replace(/^v/, ""))
  const right = release.exec(minimum.replace(/^v/, ""))
  if (left?.[4] && left[4].split(/[.-]/)[0] !== right?.[4]?.split(/[.-]/)[0]) return false
  return !left || !right || (left[1] === right[1] && left[2] === right[2])
}

export function requirements(minimum: string) {
  return {
    version: (running: string) => compatible(running, minimum),
    allowReplacement: (running: string | undefined) => {
      const order = running === undefined ? undefined : compare(running, minimum)
      return order !== undefined && order <= 0
    },
  }
}
