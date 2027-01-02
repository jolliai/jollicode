import { $ } from "bun"

type Metadata = { name: string; version: string; jolliSourceCommit?: string; dist?: { integrity?: string } }

export function verifySource(pkg: Metadata, name: string, version: string, sha: string, integrity?: string) {
  if (pkg.name !== name || pkg.version !== version || pkg.jolliSourceCommit !== sha)
    throw new Error(
      `Cannot release ${name}@${version} from another or unknown commit. Retry the original run or bump the version.`,
    )
  if (integrity && pkg.dist?.integrity !== integrity)
    throw new Error(`Different package contents for ${name}@${version}. Retry the original run or bump the version.`)
}

if (import.meta.main) {
  const sha = process.env.GITHUB_SHA
  const version = process.env.VERSION
  if (!sha || !version) throw new Error("Expected GITHUB_SHA and VERSION")

  // Finish all reads before creating a draft or publishing even the first package.
  const pending: string[] = []
  for (const file of process.argv.slice(2)) {
    const pkg: Metadata = await $`tar -xOf ${file} package/package.json`.json()
    verifySource(pkg, pkg.name, version, sha)
    const spec = `${pkg.name}@${version}`
    const result = await $`npm view ${spec} name version jolliSourceCommit dist --json`.quiet().nothrow()
    const metadata = result.json()
    if (result.exitCode === 0) {
      // A rebuild at the same commit can have a different signature. Only resume the original tarballs.
      const digest = Bun.CryptoHasher.hash("sha512", await Bun.file(file).arrayBuffer(), "base64")
      verifySource(metadata, pkg.name, version, sha, `sha512-${digest}`)
      continue
    }
    if (metadata?.error?.code !== "E404") throw new Error(`Cannot check npm metadata for ${spec}`)
    pending.push(file)
  }
  for (const file of pending) console.log(file)
}
