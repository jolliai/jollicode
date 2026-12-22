import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import fs from "fs/promises"
import path from "path"
import { ProjectTrustRoot } from "@opencode-ai/core/project/trust-root"
import { tmpdir } from "./fixture/tmpdir"

async function repository(directory: string) {
  await fs.mkdir(directory, { recursive: true })
  await $`git init`.cwd(directory).quiet()
  await $`git config core.fsmonitor false`.cwd(directory).quiet()
  await $`git config commit.gpgsign false`.cwd(directory).quiet()
  await $`git config user.email test@opencode.test`.cwd(directory).quiet()
  await $`git config user.name Test`.cwd(directory).quiet()
  await $`git commit --allow-empty -m root`.cwd(directory).quiet()
}

async function forged(directory: string, pointer: string) {
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(path.join(directory, ".git"), `gitdir: ${pointer}\n`)
}

async function gitCommonDirectory(directory: string) {
  return fs.realpath(path.resolve(directory, (await $`git rev-parse --git-common-dir`.cwd(directory).text()).trim()))
}

function root(worktree: string, directory = worktree) {
  return ProjectTrustRoot.resolve({ directory, worktree })
}

describe("ProjectTrustRoot", () => {
  test("uses the git directory for a repository and its registered worktrees", async () => {
    await using tmp = await tmpdir()
    const main = path.join(tmp.path, "main")
    const linked = path.join(tmp.path, "linked")
    await repository(main)
    await $`git worktree add --detach ${linked} HEAD`.cwd(main).quiet()
    await fs.mkdir(path.join(main, "nested"))

    const expected = path.join(main, ".git")
    expect(String(await root(main))).toBe(expected)
    expect(String(await root(main, path.join(main, "nested")))).toBe(expected)
    expect(String(await root(linked))).toBe(expected)
  })

  test("uses the opened directory outside a repository", async () => {
    await using tmp = await tmpdir()
    const directory = path.join(tmp.path, "plain")
    const link = path.join(tmp.path, "link")
    await fs.mkdir(directory)
    await fs.symlink(directory, link)

    expect(String(await root(path.parse(directory).root, link))).toBe(directory)
  })

  test("keeps clones and submodules separate", async () => {
    await using tmp = await tmpdir()
    const main = path.join(tmp.path, "main")
    const clone = path.join(tmp.path, "clone")
    const parent = path.join(tmp.path, "parent")
    await repository(main)
    await repository(parent)
    await $`git clone ${main} ${clone}`.quiet()
    await $`git -c protocol.file.allow=always submodule add ${main} child`.cwd(parent).quiet()

    expect(String(await root(clone))).toBe(path.join(clone, ".git"))
    expect(String(await root(path.join(parent, "child")))).toBe(path.join(parent, "child"))
  })

  test("does not follow a forged .git to another repository", async () => {
    await using tmp = await tmpdir()
    const main = path.join(tmp.path, "main")
    const linked = path.join(tmp.path, "linked")
    const target = path.join(main, ".git")
    await repository(main)
    await $`git worktree add --detach ${linked} HEAD`.cwd(main).quiet()

    const file = path.join(tmp.path, "file")
    await forged(file, target)

    const entry = path.join(tmp.path, "entry")
    await forged(entry, path.join(target, "worktrees", "linked"))

    const symlink = path.join(tmp.path, "symlink")
    await fs.mkdir(symlink)
    await fs.symlink(target, path.join(symlink, ".git"))

    const common = path.join(tmp.path, "common")
    await repository(common)
    await fs.writeFile(path.join(common, ".git", "commondir"), target)

    const metadata = path.join(tmp.path, "metadata")
    const own = path.join(metadata, "worktrees", "linked")
    await forged(metadata, "./worktrees/linked")
    await fs.mkdir(own, { recursive: true })
    await fs.copyFile(path.join(target, "HEAD"), path.join(own, "HEAD"))
    await fs.writeFile(path.join(own, "commondir"), target)
    await fs.writeFile(path.join(own, "gitdir"), path.join(metadata, ".git"))

    for (const directory of [file, entry, symlink, common, metadata]) {
      // Git itself is fooled, which is why its answer cannot identify a trusted project.
      expect(await gitCommonDirectory(directory)).toBe(target)
      expect(String(await root(directory))).toBe(directory)
    }
  })
})
