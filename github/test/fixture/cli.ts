import { chmod } from "node:fs/promises"

async function main() {
  if (process.argv.includes("--version")) {
    console.log("jollicode v0.1.0")
    return
  }
  const prompt = process.argv.at(-1) ?? ""
  if (!process.argv.includes("--auto")) throw Error("permission missing")
  if (process.env.GITHUB_TOKEN || process.env.ACTIONS_RUNTIME_TOKEN || process.env.WORKFLOW_PRIVATE_SECRET)
    throw Error("secret leaked")
  if (
    !prompt.includes("last-page-comment") ||
    !prompt.includes("attachment") ||
    !prompt.includes("/jollicode fix this")
  )
    throw Error("context missing")
  if (await Bun.file("unrelated.txt").exists()) throw Error("wrong branch base")
  if (prompt.includes("self-commit") && (!prompt.includes("inline review request") || !prompt.includes("@@ diff")))
    throw Error("review context missing")
  const id = prompt.match(/run:(\d+)/)?.[1]
  if (!id) throw Error("missing fixture run")
  await Bun.write("changed.txt", "fixture edit " + id)
  await Bun.write(".gitattributes", "*.txt filter=secret\n")
  const git = async (args: string[]) => {
    const child = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args])
    if ((await child.exited) !== 0) throw Error("fixture git failed")
  }
  if (prompt.includes("change-config")) await git(["config", "filter.secret.required", "true"])
  await Bun.write(".git/hooks/pre-commit", "#!/bin/sh\nprintf hook-ran > hook-marker\n")
  await chmod(".git/hooks/pre-commit", 0o755)
  if (prompt.includes("self-commit")) {
    await git(["config", "user.email", "fixture@example.invalid"])
    await git(["config", "branch.fixture.remote", "origin"])
    await git(["config", "branch.fixture.merge", "refs/heads/main"])
    await git(["config", "submodule.fixture.url", "https://example.invalid/module.git"])
    await git(["add", "."])
    await git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "model commit"])
  }
  console.log("non-JSON startup diagnostic")
  for (const value of [1, null, "diagnostic", [], { diagnostic: "no envelope" }]) console.log(JSON.stringify(value))
  console.log(JSON.stringify({ type: "text", part: { text: "Fixture task completed" } }))
}

await main()
