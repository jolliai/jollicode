import { appendFile, readFile } from "node:fs/promises"
import path from "node:path"
import { context, record, taskPrompt, text } from "./context"
import { resolveCli, runCli } from "./cli"
import { github, readComments, repositoryToken } from "./github"
import { createRepository } from "./git"

const input = (name: string) => process.env[`INPUT_${name.toUpperCase()}`] ?? ""
export async function main() {
  const payload: unknown = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH ?? "", "utf8"))
  const task = context(process.env.GITHUB_EVENT_NAME ?? "", payload, {
    prompt: input("prompt"),
    mentions: input("mentions") || "/jollicode,@jollicode",
  })
  if (!task) {
    console.log("Event or mention does not request a Jolli task; skipped")
    return
  }
  const repository = process.env.GITHUB_REPOSITORY ?? ""
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid GITHUB_REPOSITORY")
  const cwd = path.resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), input("working_directory") || ".")
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  const token = await repositoryToken(
    input("use_github_token") || "true",
    input("oidc_base_url") || "https://api.jolli.ai",
  )
  const timeout = setTimeout(stop, 30 * 60_000)
  const api = github(token)
  const route = `/repos/${repository}`
  const state: { reaction?: unknown; link: string; checkout?: Awaited<ReturnType<typeof createRepository>> } = {
    link: "",
  }
  try {
    if (task.actor) {
      const access = record(await api(`${route}/collaborators/${encodeURIComponent(task.actor)}/permission`))
      if (!["admin", "maintain", "write"].includes(text(access.permission))) {
        console.log("The actor lacks write permission; skipped")
        return
      }
    }
    const detail = task.number ? await api(`${route}/${task.pr ? "pulls" : "issues"}/${task.number}`) : undefined
    if (task.pr) {
      const source = record(record(detail).head).repo
      if (!source || text(record(source).full_name).toLowerCase() !== repository.toLowerCase()) {
        console.log("Pull request head is outside the workflow repository; skipped")
        return
      }
    }
    const checkout = await createRepository(cwd, repository, token, controller.signal)
    state.checkout = checkout
    const git = checkout.git
    if ((await git(["status", "--porcelain"])).stdout.trim())
      throw new Error("The checkout must be clean before running Jolli")
    const credential = await git(["config", "--get-regexp", "http(\\..*)?\\.extraheader"]).catch(() => undefined)
    if (credential?.stdout.trim()) throw new Error("Use actions/checkout with persist-credentials: false")
    if (task.comment)
      state.reaction = await api(
        `${route}/${task.review ? "pulls" : "issues"}/comments/${task.comment}/reactions`,
        "POST",
        {
          content: "eyes",
        },
      )
    const repo = record(await api(route))
    const defaultBranch = text(repo.default_branch)
    const branch = `jolli-${task.number ?? task.event}-${process.env.GITHUB_RUN_ID ?? Date.now()}.${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`
    const base = task.pr ? text(record(record(detail).base).ref) : defaultBranch
    await git(["check-ref-format", `refs/heads/${base}`])
    const initial = await checkout.checkout(task.pr ? `refs/pull/${task.number}/head` : `refs/heads/${base}`, branch)
    const comments = task.number ? await readComments(api, `${route}/issues/${task.number}`) : undefined
    const reviewComments = task.pr ? await readComments(api, `${route}/pulls/${task.number}`) : undefined
    const cli = await resolveCli(input("cli_version"), cwd, controller.signal)
    console.log(`Using ${cli.key}`)
    const result = await runCli({
      binary: cli.binary,
      cwd,
      signal: controller.signal,
      model: input("model") || undefined,
      variant: input("variant") || undefined,
      agent: input("agent") || undefined,
      prompt: taskPrompt(task.prompt, { detail, comments, reviewComments, review: task.reviewContext }),
    })
    if ((await git(["status", "--porcelain"])).stdout.trim()) {
      await git(["add", "--all"])
      await git([
        "-c",
        "user.name=Jolli Code",
        "-c",
        "user.email=actions@jolli.ai",
        "commit",
        "-m",
        `${task.commitPrefix}: ${task.title.slice(0, 120)}`,
      ])
    }
    await git(["merge-base", "--is-ancestor", initial, "HEAD"])
    if ((await git(["rev-parse", "HEAD"])).stdout.trim() !== initial) {
      await checkout.push(branch)
      const pr = record(
        await api(`${route}/pulls`, "POST", {
          title: task.title,
          draft: true,
          head: branch,
          base,
          body: `${result.slice(0, 60_000)}\n\nSource: ${task.event}${task.number ? ` #${task.number}` : ""}`,
        }),
      )
      state.link = text(pr.html_url)
    }
    if (task.number)
      await api(`${route}/issues/${task.number}/comments`, "POST", {
        body: `${result.slice(0, 60_000)}${state.link ? `\n\n${state.link}` : ""}`,
      })
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${result}\n${state.link}\n`)
    if (process.env.GITHUB_OUTPUT)
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `cli_cache_key=${cli.key}\n${state.link ? `pull_request_url=${state.link}\n` : ""}`,
      )
    console.log(result)
  } finally {
    clearTimeout(timeout)
    process.off("SIGTERM", stop)
    process.off("SIGINT", stop)
    await state.checkout?.dispose()
    if (task.comment && state.reaction) {
      const id = record(state.reaction).id
      if (typeof id === "number")
        await api(
          `${route}/${task.review ? "pulls" : "issues"}/comments/${task.comment}/reactions/${id}`,
          "DELETE",
        ).catch(() => undefined)
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Action failed")
  process.exitCode = 1
})
