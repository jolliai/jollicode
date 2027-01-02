import { $ } from "bun"
import { releaseEntry } from "./changelog"
import { gt, valid } from "semver"

type Release = { id: number; tag_name: string; draft: boolean }

export function plan(product: "cli" | "desktop", changelog: string, releases: Release[]) {
  const entry = releaseEntry(changelog)
  const prefix = product + "-v"
  const tag = prefix + entry.version
  for (const release of releases) {
    if (release.draft || !release.tag_name.startsWith(prefix)) continue
    const version = valid(release.tag_name.slice(prefix.length))
    if (version && !gt(entry.version, version)) throw new Error(`${tag} must be newer than ${release.tag_name}`)
  }
  const existing = releases.filter((release) => release.tag_name === tag && release.draft)
  if (existing.length > 1) throw new Error(`Multiple drafts for ${tag}`)
  return { ...entry, tag, draft: existing.at(0)?.id }
}

if (import.meta.main) {
  const [product, action] = process.argv.slice(2)
  if (product !== "cli" && product !== "desktop") throw new Error("Choose cli or desktop")
  if (action && action !== "--draft") throw new Error("Expected --draft or no action")
  const repo = product === "cli" ? "jolliai/jollicode" : "jolliai/jollicode-releases"
  const path = `repos/${repo}/releases`
  const changelog = await Bun.file(`packages/${product}/CHANGELOG.md`).text()
  if (!action) {
    console.log(plan(product, changelog, []))
    process.exit(0)
  }
  const sha = process.env.GITHUB_SHA
  if (
    process.env.GITHUB_REPOSITORY !== "jolliai/jollicode" ||
    process.env.GITHUB_REF !== "refs/heads/dev" ||
    process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    !sha
  )
    throw new Error("Drafts require a manual Jolli dev release")
  const pages: Release[][] = await $`gh api ${path} --paginate --slurp`.json()
  const entry = plan(product, changelog, pages.flat())
  const target = product === "cli" ? { target_commitish: sha } : {}
  const payload = {
    tag_name: entry.tag,
    name: `Jolli Code ${product === "cli" ? "CLI" : "Desktop"} ${entry.version}`,
    body: entry.notes,
    draft: true,
    ...target,
  }
  // Keep the response ID and tag. A newly created draft may not yet appear in the release list.
  const endpoint = entry.draft ? `${path}/${entry.draft}` : path
  const method = entry.draft ? "PATCH" : "POST"
  const result = Bun.spawnSync(["gh", "api", "-X", method, endpoint, "--input", "-"], {
    stdin: Buffer.from(JSON.stringify(payload)),
    stderr: "inherit",
  })
  if (result.exitCode !== 0) throw new Error(`Failed to save draft ${entry.tag}`)
  const release: Release = JSON.parse(result.stdout.toString())
  if (!release.draft || release.tag_name !== entry.tag || (entry.draft && release.id !== entry.draft))
    throw new Error(`Unexpected draft for ${entry.tag}`)
  console.log(`Created or refreshed ${entry.tag} (${release.id})`)
}
