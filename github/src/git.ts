import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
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
  const gitDirectory = path.join(worktree, ".git")
  const config = path.join(gitDirectory, "config")
  const attributes = path.join(gitDirectory, "info", "attributes")
  const root = await mkdtemp(path.join(await realpath(process.env.RUNNER_TEMP ?? tmpdir()), "jolli-publish-"))
  const hooks = path.join(root, "hooks")
  const globalConfig = path.join(root, "config")
  const globalAttributes = path.join(root, "attributes")
  const publisher = path.join(root, "repository.git")
  const publisherConfig = path.join(publisher, "config")
  const env = {
    ...environment(),
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: "0",
  }
  const git = (args: string[], directory = worktree, authenticated = false) =>
    command(
      [
        "git",
        "-c",
        `core.hooksPath=${hooks}`,
        "-c",
        "core.fsmonitor=false",
        "-c",
        `core.attributesFile=${globalAttributes}`,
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
          ...(directory === worktree ? { GIT_DIR: gitDirectory, GIT_WORK_TREE: worktree } : {}),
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
  try {
    const snapshot = await readMetadata()
    await mkdir(hooks, { mode: 0o500 })
    await writeFile(globalConfig, "", { mode: 0o400 })
    await writeFile(globalAttributes, "", { mode: 0o400 })
    await git(["init", "--bare", publisher], root)
    const publisherSettings = await readFile(publisherConfig)
    const checkPublisher = async () => {
      const validDirectory = async (name: string) =>
        (await statIfExists(name))?.isDirectory() && (await realpath(name)) === name
      if (
        !(await validDirectory(root)) ||
        !(await validDirectory(hooks)) ||
        !(await validDirectory(publisher)) ||
        (await readdir(hooks)).length !== 0 ||
        (await regularFile(globalConfig))?.length !== 0 ||
        (await regularFile(globalAttributes))?.length !== 0 ||
        (await statIfExists(path.join(publisher, "commondir"))) ||
        !(await regularFile(publisherConfig))?.equals(publisherSettings)
      )
        throw new Error("Git publisher metadata changed during the task")
    }
    const readSettings = async () =>
      (
        await command(
          ["git", "config", "--file", config, "--no-includes", "--null", "--list"],
          {
            cwd: publisher,
            env: { ...env, GIT_DIR: publisher },
            signal,
          },
          "latin1",
        )
      ).stdout
        .split("\0")
        .filter(Boolean)
    const settings = await readSettings()
    if (
      settings.some((entry) =>
        /^(filter\.|include\.|includeif\.|extensions\.worktreeconfig$)/i.test(entry.split("\n", 1)[0]!),
      )
    )
      throw new Error("The workflow checkout must not configure Git filters, includes, or worktree configuration")
    const fixedSettings = settings.filter(fixedSetting).join("\0")
    const checkMetadata = async () => {
      await checkPublisher()
      const current = await readMetadata()
      if (
        !current.attributes.equals(snapshot.attributes) ||
        (!current.config.equals(snapshot.config) &&
          (await readSettings()).filter(fixedSetting).join("\0") !== fixedSettings)
      )
        throw new Error("Git configuration or repository attributes changed during the task")
    }
    const local = async (args: string[]) => {
      await checkMetadata()
      return git(args)
    }
    await validate()
    return {
      git: local,
      async checkout(ref: string, branch: string) {
        await checkPublisher()
        await git(["fetch", "--no-tags", "--", remote, ref], publisher, true)
        await checkPublisher()
        const revision = (await git(["rev-parse", "FETCH_HEAD"], publisher)).stdout.trim()
        await local(["fetch", "--no-tags", "--", publisher, revision])
        await local(["checkout", "-b", branch, "FETCH_HEAD"])
        return revision
      },
      async push(branch: string) {
        const revision = (await local(["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim()
        if (!/^[a-f0-9]{40,64}$/.test(revision)) throw new Error("Invalid commit ID")
        // Import objects without credentials, then push solely from the trusted temporary repository.
        await checkMetadata()
        await git(["-c", "protocol.file.allow=always", "fetch", "--no-tags", "--", gitDirectory, revision], publisher)
        await checkPublisher()
        await git(["push", "--no-verify", "--", remote, `${revision}:refs/heads/${branch}`], publisher, true)
      },
      dispose: () => rm(root, { recursive: true, force: true }),
    }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }

  async function readMetadata() {
    if (!(await statIfExists(gitDirectory))?.isDirectory() || (await realpath(gitDirectory)) !== gitDirectory)
      throw new Error("working_directory must point to the Git checkout root with its own .git directory")
    if (await statIfExists(path.join(gitDirectory, "commondir")))
      throw new Error("Jolli requires a Git checkout with its own metadata")
    const settings = await regularFile(config)
    if (!settings) throw new Error("Missing checkout Git configuration")
    return { config: settings, attributes: (await regularFile(attributes)) ?? Buffer.alloc(0) }
  }
}

function fixedSetting(entry: string) {
  const separator = entry.indexOf("\n")
  const key = separator === -1 ? entry : entry.slice(0, separator)
  if (/^user\.(name|email)$/i.test(key)) return false
  if (/^branch\..+\.(remote|merge|rebase)$/i.test(key)) return false
  if (/^submodule\..+\.(active|url)$/i.test(key)) return false
  if (
    /^submodule\..+\.update$/i.test(key) &&
    ["checkout", "rebase", "merge", "none"].includes(entry.slice(separator + 1))
  )
    return false
  return true
}

async function statIfExists(file: string) {
  return lstat(file).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return
    throw error
  })
}

async function regularFile(file: string) {
  const info = await statIfExists(file)
  if (!info) return
  if (!info.isFile() || (await realpath(file)) !== file) throw new Error("Git metadata must be a regular file")
  return readFile(file)
}
