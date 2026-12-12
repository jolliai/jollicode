import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { command } from "./cli"
import { environment } from "./environment"

/** Authenticated git never loads the model-writable checkout's configuration, hooks or helpers. */
export async function createRepository(cwd: string, name: string, token: string, signal: AbortSignal) {
  const server = new URL(process.env.GITHUB_SERVER_URL ?? "https://github.com")
  if (server.username || server.password || server.search || server.hash || server.pathname !== "/")
    throw new Error("Invalid GitHub server URL")
  if (
    server.protocol !== "https:" &&
    !(server.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(server.hostname))
  )
    throw new Error("GitHub git operations require HTTPS")
  const remote = `${server.origin}/${name}.git`
  const worktree = await realpath(cwd)
  const root = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? tmpdir(), "jolli-publish-"))
  const hooks = path.join(root, "hooks")
  await mkdir(hooks)
  await writeFile(path.join(root, "config"), "")
  const env = {
    ...environment(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "config"),
    GIT_TERMINAL_PROMPT: "0",
  }
  const git = (args: string[], directory = cwd, authenticated = false) =>
    command(
      [
        "git",
        "-c",
        `core.hooksPath=${hooks}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        `safe.directory=${worktree}`,
        "-c",
        "commit.gpgsign=false",
        "-c",
        "credential.helper=",
        "-c",
        "http.followRedirects=false",
        ...args,
      ],
      {
        cwd: directory,
        signal,
        env: {
          ...env,
          ...(authenticated
            ? {
                GIT_CONFIG_COUNT: "1",
                GIT_CONFIG_KEY_0: `http.${remote}.extraheader`,
                GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
              }
            : {}),
        },
      },
    )
  const validate = async () => {
    for (const key of ["remote.origin.url", "remote.origin.pushurl"]) {
      const result = await git(["config", "--get-all", key]).catch(() => undefined)
      if (key.endsWith(".url") && !result?.stdout.trim()) throw new Error("Missing origin URL")
      if (
        result?.stdout
          .trim()
          .split(/\r?\n/)
          .some((url) => {
            if (url === remote || url === remote.slice(0, -4)) return false
            const ssh = /^git@([^:]+):(.+)$/.exec(url)
            const parsed = URL.parse(url)
            const repository =
              ssh?.[2] ??
              (parsed?.protocol === "ssh:" && parsed.username === "git" ? parsed.pathname.slice(1) : undefined)
            const host = ssh?.[1] ?? parsed?.hostname
            return host !== server.hostname || (repository !== name && repository !== `${name}.git`)
          })
      )
        throw new Error("Origin must point to the workflow's GitHub repository")
    }
  }
  const publisher = path.join(root, "repository.git")
  try {
    await validate()
    await git(["init", "--bare", publisher], root)
    return {
      git: (args: string[]) => git(args),
      async checkout(ref: string, branch: string) {
        await git(["fetch", "--no-tags", "--", remote, ref], publisher, true)
        const revision = (await git(["rev-parse", "FETCH_HEAD"], publisher)).stdout.trim()
        await git(["fetch", "--no-tags", "--", publisher, revision])
        await git(["checkout", "-b", branch, "FETCH_HEAD"])
        return revision
      },
      async push(branch: string) {
        await validate()
        const revision = (await git(["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim()
        if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error("Invalid commit ID")
        // Import objects without credentials, then push solely from the trusted temporary repository.
        await git(["-c", "protocol.file.allow=always", "fetch", "--no-tags", "--", cwd, revision], publisher)
        await git(["push", "--", remote, `${revision}:refs/heads/${branch}`], publisher, true)
      },
      dispose: () => rm(root, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}
