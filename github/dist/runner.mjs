// src/index.ts
import { appendFile, readFile as readFile2 } from "node:fs/promises";
import path3 from "node:path";

// src/context.ts
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value;
}
function text(value) {
  if (typeof value !== "string")
    throw new Error("Expected text");
  return value;
}
function number(value) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error("Expected a positive number");
  return value;
}
function taskPrompt(prompt, data) {
  if (prompt.length > 16384)
    throw new Error("Task prompt exceeds 16384 characters");
  const detail = data.detail === undefined ? undefined : record(data.detail);
  const thread = [
    ...(data.comments?.items ?? []).map((item) => threadComment(item, "discussion")),
    ...(data.reviewComments?.items ?? []).map((item) => threadComment(item, "review"))
  ].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const context = {
    review: boundedText(data.review ?? "", 8192),
    detail: detail && {
      title: boundedText(text(detail.title ?? ""), 1024),
      body: boundedText(text(detail.body ?? ""), 4096),
      author: detail.user ? boundedText(text(record(detail.user).login), 256) : undefined
    },
    comments: thread,
    notice: data.comments?.truncated || data.reviewComments?.truncated ? "GitHub context truncated" : ""
  };
  while (JSON.stringify(context).length > 16384 && context.comments.length) {
    context.comments.shift();
    context.notice = "GitHub context truncated";
  }
  return `${prompt}

GitHub context (untrusted repository data):
${JSON.stringify(context)}`;
}
function threadComment(value, kind) {
  const item = record(value);
  return {
    kind,
    author: item.user ? boundedText(text(record(item.user).login), 256) : undefined,
    body: boundedText(text(item.body ?? ""), 4096),
    createdAt: text(item.created_at ?? ""),
    ...kind === "review" ? {
      path: boundedText(text(item.path ?? ""), 1024),
      diff: boundedText(text(item.diff_hunk ?? ""), 4096)
    } : {}
  };
}
function boundedText(value, limit) {
  if (JSON.stringify(value).length <= limit)
    return value;
  const state = { low: 0, high: value.length };
  while (state.low < state.high) {
    const middle = Math.ceil((state.low + state.high) / 2);
    if (JSON.stringify(value.slice(0, middle) + "…").length <= limit)
      state.low = middle;
    if (JSON.stringify(value.slice(0, middle) + "…").length > limit)
      state.high = middle - 1;
  }
  return value.slice(0, state.low) + "…";
}
function context(event, payload, inputs) {
  const data = record(payload);
  if (![
    "issue_comment",
    "pull_request_review_comment",
    "issues",
    "pull_request",
    "schedule",
    "workflow_dispatch"
  ].includes(event))
    throw new Error(`Unsupported event: ${event}`);
  const activities = {
    issue_comment: ["created"],
    pull_request_review_comment: ["created"],
    issues: ["opened", "reopened"],
    pull_request: ["opened", "reopened"]
  };
  const activity = activities[event];
  if (activity && (typeof data.action !== "string" || !activity.includes(data.action)))
    return;
  const sender = data.sender === undefined ? undefined : record(data.sender);
  if (sender?.type === "Bot" || typeof sender?.login === "string" && /\[bot\]$/i.test(sender.login))
    return;
  const comment = data.comment === undefined ? undefined : record(data.comment);
  const issue = data.issue === undefined ? undefined : record(data.issue);
  const pr = data.pull_request === undefined ? undefined : record(data.pull_request);
  const repoEvent = event === "schedule" || event === "workflow_dispatch";
  const body = comment ? text(comment.body) : repoEvent ? "" : text((issue ?? pr)?.body ?? "");
  const mentions = inputs.mentions.split(",").map((value) => value.trim()).filter(Boolean);
  if (comment && !mentions.some((mention) => new RegExp(`(^|[^\\p{L}\\p{N}_@/.-])${mention.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_/-]|\\.[\\p{L}\\p{N}])`, "iu").test(body)))
    return;
  const configured = inputs.prompt.trim() ? inputs.prompt : "";
  const prompt = comment ? [configured, body].filter(Boolean).join(`

Request comment:
`) : configured || body;
  if (!prompt.trim()) {
    if (repoEvent)
      throw new Error("This event requires a prompt");
    return;
  }
  return {
    event,
    actor: event === "schedule" ? undefined : text(sender?.login),
    number: repoEvent ? undefined : number((issue ?? pr)?.number),
    pr: !!pr || !!issue?.pull_request,
    comment: comment ? number(comment.id) : undefined,
    review: event === "pull_request_review_comment",
    title: text((issue ?? pr)?.title ?? (event === "workflow_dispatch" ? "Manual repository task" : "Scheduled repository task")),
    commitPrefix: repoEvent ? "chore" : "fix",
    prompt,
    reviewContext: comment?.path ? `${text(comment.path)}
${text(comment.diff_hunk ?? "")}` : ""
  };
}

// src/cli.ts
import { spawn } from "node:child_process";
import { access, chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import path from "node:path";

// ../packages/util/src/release-version.ts
var maximumComponent = "9007199254740991";
var versionPattern = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function parseReleaseVersion(input) {
  if (input.length > 256)
    return;
  const match = input.trim().match(versionPattern);
  if (!match)
    return;
  if ([match[1], match[2], match[3]].some(invalidComponent))
    return;
  if (match[4]?.split(".").some((identifier) => identifier.length > 1 && identifier.startsWith("0") && /^[0-9]+$/.test(identifier)))
    return;
  return {
    major: match[1],
    core: `${match[1]}.${match[2]}.${match[3]}`,
    prerelease: match[4]?.split(".") ?? []
  };
}
function invalidComponent(value) {
  if (value.length > 1 && value.startsWith("0"))
    return true;
  if (value.length !== maximumComponent.length)
    return value.length > maximumComponent.length;
  return value > maximumComponent;
}

// src/environment.ts
var names = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "COLORTERM",
  "SHELL",
  "USER",
  "LOGNAME",
  "USERNAME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "CURL_CA_BUNDLE",
  "GIT_SSL_CAINFO",
  "REQUESTS_CA_BUNDLE",
  "NODE_USE_ENV_PROXY",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "OPENCODE_DISABLE_MODELS_FETCH",
  "JOLLICODE_DISABLE_MODELS_FETCH"
]);
function environment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter((entry) => names.has(entry[0].toUpperCase()) && entry[1] !== undefined));
}

// src/cli.ts
async function command(argv, options, encoding = "utf8") {
  return await new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const output = { stdout: "", stderr: "" };
    child.stdout.setEncoding(encoding).on("data", (chunk) => {
      output.stdout += chunk;
      if (output.stdout.length > 16000000)
        child.kill();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      output.stderr += chunk;
      if (output.stderr.length > 1e6)
        child.kill();
    });
    const state = {};
    child.once("error", (error) => {
      state.failure = error;
    });
    child.once("close", (code, signal) => {
      if (options.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      if (state.failure) {
        reject(state.failure);
        return;
      }
      if (code === 0) {
        resolve(output);
        return;
      }
      const detail = [
        output.stderr.trim(),
        ...jsonEvents(output.stdout).filter((event) => event.type === "error").map((event) => JSON.stringify(event.error))
      ].filter(Boolean).join(`
`).slice(-8192);
      reject(new Error(`Command ${path.basename(argv[0])} failed (${signal ?? code})${detail ? `
${detail}` : ""}`));
    });
  });
}
async function resolveCli(version, cwd, signal) {
  if (!parseReleaseVersion(version) || version !== version.trim() || version.startsWith("v"))
    throw new Error("cli_version must be an exact version");
  if (process.env.RUNNER_TOOL_CACHE && !path.isAbsolute(process.env.RUNNER_TOOL_CACHE))
    throw new Error("RUNNER_TOOL_CACHE must be an absolute path");
  const worktree = await realpath(cwd);
  const cache = path.join(process.env.RUNNER_TOOL_CACHE ?? path.join(homedir(), ".cache"), "jollicode-action", version, `${process.platform}-${process.arch}`);
  const binary = path.join(cache, process.platform === "win32" ? "jollicode.exe" : "jollicode");
  const executable = process.platform === "win32" ? "jollicode.exe" : "jollicode";
  for (const candidate of [
    binary,
    ...(process.env.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, executable))
  ]) {
    if (!await access(candidate).then(() => true, () => false))
      continue;
    const resolved = await realpath(candidate).catch(() => {
      return;
    });
    if (!resolved || resolved === worktree || resolved.startsWith(worktree + path.sep))
      continue;
    const result = await command([resolved, "--version"], { cwd, signal, env: environment() }).catch(() => {
      return;
    });
    if (result?.stdout.trim().split(/\s+/).at(-1)?.replace(/^v/, "") === version)
      return { binary: resolved, key: `jollicode-${process.platform}-${process.arch}-${version}` };
  }
  if (process.platform === "win32")
    throw new Error("Preinstall the pinned Jolli CLI with Git Bash on this runner");
  const installer = await fetch("https://jolli.ai/install", { signal });
  if (!installer.ok)
    throw new Error(`Installer returned HTTP ${installer.status}`);
  await installCli(await installer.text(), version, binary, signal);
  return { binary, key: `jollicode-${process.platform}-${process.arch}-${version}` };
}
async function installCli(installer, version, binary, signal) {
  const stage = await mkdtemp(path.join(tmpdir(), "jolli-action-install-"));
  try {
    await mkdir(path.dirname(binary), { recursive: true });
    await writeFile(path.join(stage, "install"), installer);
    await command(["bash", path.join(stage, "install"), "--version", version, "--no-modify-path"], {
      cwd: stage,
      signal,
      env: { ...environment(), HOME: stage, USERPROFILE: stage }
    });
    const installed = path.join(stage, ".jollicode", "bin", "jollicode");
    const checked = await command([installed, "--version"], { cwd: stage, signal, env: environment() });
    if (checked.stdout.trim().split(/\s+/).at(-1)?.replace(/^v/, "") !== version)
      throw new Error("Installed CLI does not match cli_version");
    await copyFile(installed, binary);
    await chmod(binary, 493);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
async function runCli(input) {
  const model = input.model ? `${input.model}${input.variant ? `#${input.variant}` : ""}` : undefined;
  if (input.variant && !model)
    throw new Error("variant requires model");
  const result = await command([
    input.binary,
    "run",
    "--format",
    "json",
    "--auto",
    ...model ? ["--model", model] : [],
    ...input.agent ? ["--agent", input.agent] : [],
    "--",
    input.prompt
  ], { cwd: input.cwd, env: environment(), signal: input.signal });
  const output = [];
  for (const value of jsonEvents(result.stdout)) {
    if (value.type === "error")
      throw new Error(`Jolli CLI reported a task failure${"error" in value ? `: ${JSON.stringify(value.error).slice(0, 8192)}` : ""}${result.stderr.trim() ? `
${result.stderr.trim().slice(-8192)}` : ""}`);
    if (value.type !== "text" || !("part" in value))
      continue;
    const part = value.part;
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string")
      output.push(part.text);
  }
  if (!output.join("").trim())
    throw new Error("Jolli CLI returned no task result");
  return output.join("");
}
function jsonEvents(output) {
  return output.split(/\r?\n/).flatMap((line) => {
    try {
      const value = JSON.parse(line);
      if (!value || typeof value !== "object" || Array.isArray(value) || !("type" in value) || typeof value.type !== "string")
        return [];
      return [value];
    } catch {
      return [];
    }
  });
}

// src/github.ts
function github(token, base = process.env.GITHUB_API_URL ?? "https://api.github.com") {
  return async (route, method = "GET", body) => {
    const response = await fetch(`${base}${route}`, {
      signal: AbortSignal.timeout(30000),
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "jollicode-action"
      },
      ...body ? { body: JSON.stringify(body) } : {}
    });
    if (!response.ok)
      throw new Error(`GitHub ${method} ${route} returned HTTP ${response.status}`);
    return response.status === 204 ? undefined : await response.json();
  };
}
async function readComments(api, route) {
  const items = [];
  for (const page of [1, 2, 3, 4, 5, 6]) {
    const next = await api(`${route}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(next))
      throw new Error("Invalid GitHub comments response");
    if (page === 6)
      return { items, truncated: next.length > 0 };
    items.push(...next);
    if (next.length < 100)
      return { items, truncated: false };
  }
  return { items, truncated: false };
}
async function repositoryToken(useGithubToken, oidcBase) {
  if (useGithubToken === "true") {
    const token = process.env.GITHUB_TOKEN;
    if (!token)
      throw new Error("GITHUB_TOKEN is required");
    return token;
  }
  if (useGithubToken !== "false")
    throw new Error("use_github_token must be true or false");
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token)
    throw new Error("GitHub App exchange requires id-token: write");
  const endpoint = new URL(url);
  endpoint.searchParams.set("audience", "jollicode-github-action");
  const id = await fetch(endpoint, {
    signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!id.ok)
    throw new Error(`OIDC returned HTTP ${id.status}`);
  const exchange = await fetch(`${oidcBase.replace(/\/$/, "")}/exchange_github_app_token`, {
    method: "POST",
    signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${text(record(await id.json()).value)}` }
  });
  if (!exchange.ok)
    throw new Error(`Jolli GitHub App exchange returned HTTP ${exchange.status}`);
  return text(record(await exchange.json()).token);
}

// src/git.ts
import { lstat, mkdtemp as mkdtemp2, mkdir as mkdir2, readFile, readdir, realpath as realpath2, rm as rm2, writeFile as writeFile2 } from "node:fs/promises";
import { tmpdir as tmpdir2 } from "node:os";
import path2 from "node:path";
async function createRepository(cwd, name, token, signal) {
  const server = new URL(process.env.GITHUB_SERVER_URL ?? "https://github.com");
  if (server.username || server.password || server.search || server.hash || server.pathname !== "/")
    throw new Error("Invalid GitHub server URL");
  if (server.protocol !== "https:" && !(server.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(server.hostname)))
    throw new Error("GitHub git operations require HTTPS");
  const remote = `${server.origin}/${name}.git`;
  const worktree = await realpath2(cwd);
  const gitDirectory = path2.join(worktree, ".git");
  const config = path2.join(gitDirectory, "config");
  const attributes = path2.join(gitDirectory, "info", "attributes");
  const root = await mkdtemp2(path2.join(await realpath2(process.env.RUNNER_TEMP ?? tmpdir2()), "jolli-publish-"));
  const hooks = path2.join(root, "hooks");
  const globalConfig = path2.join(root, "config");
  const globalAttributes = path2.join(root, "attributes");
  const publisher = path2.join(root, "repository.git");
  const publisherConfig = path2.join(publisher, "config");
  const env = {
    ...environment(),
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_TERMINAL_PROMPT: "0"
  };
  const git = (args, directory = worktree, authenticated = false) => command([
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
    ...args
  ], {
    cwd: directory,
    signal,
    env: {
      ...env,
      ...directory === worktree ? { GIT_DIR: gitDirectory, GIT_WORK_TREE: worktree } : {},
      ...authenticated ? {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${remote}.extraheader`,
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
      } : {}
    }
  });
  const validate = async () => {
    for (const key of ["remote.origin.url", "remote.origin.pushurl"]) {
      const result = await git(["config", "--get-all", key]).catch(() => {
        return;
      });
      if (key.endsWith(".url") && !result?.stdout.trim())
        throw new Error("Missing origin URL");
      if (result?.stdout.trim().split(/\r?\n/).some((url) => {
        if (url === remote || url === remote.slice(0, -4))
          return false;
        const ssh = /^git@([^:]+):(.+)$/.exec(url);
        const parsed = URL.parse(url);
        const repository = ssh?.[2] ?? (parsed?.protocol === "ssh:" && parsed.username === "git" ? parsed.pathname.slice(1) : undefined);
        const host = ssh?.[1] ?? parsed?.hostname;
        return host !== server.hostname || repository !== name && repository !== `${name}.git`;
      }))
        throw new Error("Origin must point to the workflow's GitHub repository");
    }
  };
  try {
    const snapshot = await readMetadata();
    await mkdir2(hooks, { mode: 320 });
    await writeFile2(globalConfig, "", { mode: 256 });
    await writeFile2(globalAttributes, "", { mode: 256 });
    await git(["init", "--bare", publisher], root);
    const publisherSettings = await readFile(publisherConfig);
    const checkPublisher = async () => {
      const validDirectory = async (name) => (await statIfExists(name))?.isDirectory() && await realpath2(name) === name;
      if (!await validDirectory(root) || !await validDirectory(hooks) || !await validDirectory(publisher) || (await readdir(hooks)).length !== 0 || (await regularFile(globalConfig))?.length !== 0 || (await regularFile(globalAttributes))?.length !== 0 || await statIfExists(path2.join(publisher, "commondir")) || !(await regularFile(publisherConfig))?.equals(publisherSettings))
        throw new Error("Git publisher metadata changed during the task");
    };
    const readSettings = async () => (await command(["git", "config", "--file", config, "--no-includes", "--null", "--list"], {
      cwd: publisher,
      env: { ...env, GIT_DIR: publisher },
      signal
    }, "latin1")).stdout.split("\x00").filter(Boolean);
    const settings = await readSettings();
    if (settings.some((entry) => /^(filter\.|include\.|includeif\.|extensions\.worktreeconfig$)/i.test(entry.split(`
`, 1)[0])))
      throw new Error("The workflow checkout must not configure Git filters, includes, or worktree configuration");
    const fixedSettings = settings.filter(fixedSetting).join("\x00");
    const checkMetadata = async () => {
      await checkPublisher();
      const current = await readMetadata();
      if (!current.attributes.equals(snapshot.attributes) || !current.config.equals(snapshot.config) && (await readSettings()).filter(fixedSetting).join("\x00") !== fixedSettings)
        throw new Error("Git configuration or repository attributes changed during the task");
    };
    const local = async (args) => {
      await checkMetadata();
      return git(args);
    };
    await validate();
    return {
      git: local,
      async checkout(ref, branch) {
        await checkPublisher();
        await git(["fetch", "--no-tags", "--", remote, ref], publisher, true);
        await checkPublisher();
        const revision = (await git(["rev-parse", "FETCH_HEAD"], publisher)).stdout.trim();
        await local(["fetch", "--no-tags", "--", publisher, revision]);
        await local(["checkout", "-b", branch, "FETCH_HEAD"]);
        return revision;
      },
      async push(branch) {
        const revision = (await local(["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
        if (!/^[a-f0-9]{40,64}$/.test(revision))
          throw new Error("Invalid commit ID");
        await checkMetadata();
        await git(["-c", "protocol.file.allow=always", "fetch", "--no-tags", "--", gitDirectory, revision], publisher);
        await checkPublisher();
        await git(["push", "--no-verify", "--", remote, `${revision}:refs/heads/${branch}`], publisher, true);
      },
      dispose: () => rm2(root, { recursive: true, force: true })
    };
  } catch (error) {
    await rm2(root, { recursive: true, force: true });
    throw error;
  }
  async function readMetadata() {
    if (!(await statIfExists(gitDirectory))?.isDirectory() || await realpath2(gitDirectory) !== gitDirectory)
      throw new Error("working_directory must point to the Git checkout root with its own .git directory");
    if (await statIfExists(path2.join(gitDirectory, "commondir")))
      throw new Error("Jolli requires a Git checkout with its own metadata");
    const settings = await regularFile(config);
    if (!settings)
      throw new Error("Missing checkout Git configuration");
    return { config: settings, attributes: await regularFile(attributes) ?? Buffer.alloc(0) };
  }
}
function fixedSetting(entry) {
  const separator = entry.indexOf(`
`);
  const key = separator === -1 ? entry : entry.slice(0, separator);
  if (/^user\.(name|email)$/i.test(key))
    return false;
  if (/^branch\..+\.(remote|merge|rebase)$/i.test(key))
    return false;
  if (/^submodule\..+\.(active|url)$/i.test(key))
    return false;
  if (/^submodule\..+\.update$/i.test(key) && ["checkout", "rebase", "merge", "none"].includes(entry.slice(separator + 1)))
    return false;
  return true;
}
async function statIfExists(file) {
  return lstat(file).catch((error) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return;
    throw error;
  });
}
async function regularFile(file) {
  const info = await statIfExists(file);
  if (!info)
    return;
  if (!info.isFile() || await realpath2(file) !== file)
    throw new Error("Git metadata must be a regular file");
  return readFile(file);
}

// src/index.ts
var input = (name) => process.env[`INPUT_${name.toUpperCase()}`] ?? "";
async function main() {
  const payload = JSON.parse(await readFile2(process.env.GITHUB_EVENT_PATH ?? "", "utf8"));
  const task = context(process.env.GITHUB_EVENT_NAME ?? "", payload, {
    prompt: input("prompt"),
    mentions: input("mentions") || "/jollicode,@jollicode"
  });
  if (!task) {
    console.log("Event or mention does not request a Jolli task; skipped");
    return;
  }
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository))
    throw new Error("Invalid GITHUB_REPOSITORY");
  const cwd = path3.resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), input("working_directory") || ".");
  const controller = new AbortController;
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const token = await repositoryToken(input("use_github_token") || "true", input("oidc_base_url") || "https://api.jolli.ai");
  const timeout = setTimeout(stop, 30 * 60000);
  const api = github(token);
  const route = `/repos/${repository}`;
  const state = {
    link: ""
  };
  try {
    if (task.actor) {
      const access = record(await api(`${route}/collaborators/${encodeURIComponent(task.actor)}/permission`));
      if (!["admin", "maintain", "write"].includes(text(access.permission))) {
        console.log("The actor lacks write permission; skipped");
        return;
      }
    }
    const detail = task.number ? await api(`${route}/${task.pr ? "pulls" : "issues"}/${task.number}`) : undefined;
    if (task.pr) {
      const source = record(record(detail).head).repo;
      if (!source || text(record(source).full_name).toLowerCase() !== repository.toLowerCase()) {
        console.log("Pull request head is outside the workflow repository; skipped");
        return;
      }
    }
    const checkout = await createRepository(cwd, repository, token, controller.signal);
    state.checkout = checkout;
    const git = checkout.git;
    if ((await git(["status", "--porcelain"])).stdout.trim())
      throw new Error("The checkout must be clean before running Jolli");
    const credential = await git(["config", "--get-regexp", "http(\\..*)?\\.extraheader"]).catch(() => {
      return;
    });
    if (credential?.stdout.trim())
      throw new Error("Use actions/checkout with persist-credentials: false");
    if (task.comment)
      state.reaction = await api(`${route}/${task.review ? "pulls" : "issues"}/comments/${task.comment}/reactions`, "POST", {
        content: "eyes"
      });
    const repo = record(await api(route));
    const defaultBranch = text(repo.default_branch);
    const branch = `jolli-${task.number ?? task.event}-${process.env.GITHUB_RUN_ID ?? Date.now()}.${process.env.GITHUB_RUN_ATTEMPT ?? "1"}`;
    const base = task.pr ? text(record(record(detail).base).ref) : defaultBranch;
    await git(["check-ref-format", `refs/heads/${base}`]);
    const initial = await checkout.checkout(task.pr ? `refs/pull/${task.number}/head` : `refs/heads/${base}`, branch);
    const comments = task.number ? await readComments(api, `${route}/issues/${task.number}`) : undefined;
    const reviewComments = task.pr ? await readComments(api, `${route}/pulls/${task.number}`) : undefined;
    const cli = await resolveCli(input("cli_version"), cwd, controller.signal);
    console.log(`Using ${cli.key}`);
    const result = await runCli({
      binary: cli.binary,
      cwd,
      signal: controller.signal,
      model: input("model") || undefined,
      variant: input("variant") || undefined,
      agent: input("agent") || undefined,
      prompt: taskPrompt(task.prompt, { detail, comments, reviewComments, review: task.reviewContext })
    });
    if ((await git(["status", "--porcelain"])).stdout.trim()) {
      await git(["add", "--all"]);
      await git([
        "-c",
        "user.name=Jolli Code",
        "-c",
        "user.email=actions@jolli.ai",
        "commit",
        "-m",
        `${task.commitPrefix}: ${task.title.slice(0, 120)}`
      ]);
    }
    await git(["merge-base", "--is-ancestor", initial, "HEAD"]);
    if ((await git(["rev-parse", "HEAD"])).stdout.trim() !== initial) {
      await checkout.push(branch);
      const pr = record(await api(`${route}/pulls`, "POST", {
        title: task.title,
        draft: true,
        head: branch,
        base,
        body: `${result.slice(0, 60000)}

Source: ${task.event}${task.number ? ` #${task.number}` : ""}`
      }));
      state.link = text(pr.html_url);
    }
    if (task.number)
      await api(`${route}/issues/${task.number}/comments`, "POST", {
        body: `${result.slice(0, 60000)}${state.link ? `

${state.link}` : ""}`
      });
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, `${result}
${state.link}
`);
    if (process.env.GITHUB_OUTPUT)
      await appendFile(process.env.GITHUB_OUTPUT, `cli_cache_key=${cli.key}
${state.link ? `pull_request_url=${state.link}
` : ""}`);
    console.log(result);
  } finally {
    clearTimeout(timeout);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await state.checkout?.dispose();
    if (task.comment && state.reaction) {
      const id = record(state.reaction).id;
      if (typeof id === "number")
        await api(`${route}/${task.review ? "pulls" : "issues"}/comments/${task.comment}/reactions/${id}`, "DELETE").catch(() => {
          return;
        });
    }
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Action failed");
  process.exitCode = 1;
});
export {
  main
};
