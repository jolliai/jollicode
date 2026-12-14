import { expect, test } from "bun:test"
import { Service } from "@opencode/client/service"
import { OpenCode } from "@opencode/client/promise"
import { ServiceVersion } from "@opencode/util/service-version"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { isolatedEnv } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

test("older CLI lifecycle operations preserve the newer shared server and Desktop can still upgrade an older owner", async () => {
  await using root = await tmpdir()
  using reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = reservation.port
  reservation.stop(true)
  const env = isolatedEnv(root.path, {
    OPENCODE_FLAGS: "-jolli_login,-jolli_session",
    JOLLICODE_DB: undefined,
    OPENCODE_DB: undefined,
    JOLLICODE_DISABLE_CHANNEL_DB: undefined,
    OPENCODE_DISABLE_CHANNEL_DB: undefined,
  })
  const registration = path.join(root.path, "state", "jollicode", "service.json")
  await Bun.write(path.join(root.path, "config", "service.json"), JSON.stringify({ port, password: "fixture" }))
  const command = (version: string, entry: string, args: string[] = [], channel = "latest") => [
    process.execPath,
    "--define",
    `OPENCODE_VERSION:${JSON.stringify(version)}`,
    "--define",
    `OPENCODE_CHANNEL:${JSON.stringify(channel)}`,
    entry,
    ...args,
  ]
  const index = path.join(import.meta.dir, "../src/index.ts")
  const client = async (version: string, entry: string, args: string[] = [], channel = "latest", environment = env) => {
    const child = Bun.spawn(command(version, entry, args, channel), {
      env: environment,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(20_000),
    })
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { output, error, code }
  }
  const owner = Bun.spawn(command("0.1.1", index, ["serve", "--service"]), { env, stdout: "ignore", stderr: "pipe" })
  const ownerError = new Response(owner.stderr).text()
  try {
    const deadline = Date.now() + 30_000
    while (!(await Service.discover({ file: registration }))) {
      if (owner.exitCode !== null) throw new Error(await ownerError)
      if (Date.now() > deadline) throw new Error("Managed server did not become ready")
      await Bun.sleep(10)
    }
    const before = await Bun.file(registration).json()
    expect(before.databasePath).toBe(await realpath(path.join(root.path, "data", "jollicode", "jollicode.db")))
    using privatePort = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
    await Bun.write(
      path.join(root.path, "config", "service-pr.json"),
      JSON.stringify({ port: privatePort.port, password: "fixture" }),
    )
    privatePort.stop(true)
    await using privateOwner = Bun.spawn(command("0.1.1", index, ["serve", "--service"], "pr"), {
      env,
      stdout: "ignore",
      stderr: "pipe",
    })
    const privateError = new Response(privateOwner.stderr).text()
    const privateFile = path.join(root.path, "state", "jollicode", "service-pr.json")
    const privateDeadline = Date.now() + 30_000
    while (!(await Service.discover({ file: privateFile }))) {
      if (privateOwner.exitCode !== null) throw new Error(await privateError)
      if (Date.now() > privateDeadline) throw new Error("Private-channel service did not become ready")
      await Bun.sleep(10)
    }
    const privateInfo = await Bun.file(privateFile).json()
    expect(privateInfo.pid).toBe(privateOwner.pid)
    expect(privateInfo.pid).not.toBe(before.pid)
    expect(privateInfo.url).not.toBe(before.url)
    expect(privateInfo.databasePath).toBe(await realpath(path.join(root.path, "data", "jollicode", "jollicode-pr.db")))
    const api = OpenCode.make({ baseUrl: before.url, headers: { authorization: "Basic " + btoa("opencode:fixture") } })
    const session = await api.session.create({ location: { directory: root.path }, title: "survives older clients" })
    const worker = path.join(import.meta.dir, "fixture/managed-client.ts")
    const older = await client("0.1.0", worker)
    expect(older.error).toBe("")
    expect(older.code).toBe(0)
    expect(JSON.parse(older.output)).toEqual({ initial: before.url, reconnected: before.url, restarted: before.url })
    const restarted = await client("0.1.0", index, ["service", "restart"])
    expect(restarted.code).toBe(0)
    expect(restarted.error).toContain("was reused; it was not restarted")
    expect(restarted.output.trim()).toBe(before.url)
    const incompatible = await client("0.0.9", worker, ["--one-off"])
    expect(incompatible.code).toBe(0)
    expect(JSON.parse(incompatible.output)).toEqual({
      initial: before.url,
      reconnected: before.url,
      restarted: before.url,
    })
    const oneOff = await client("0.0.9", worker, ["--one-off"], "latest", {
      ...env,
      JOLLICODE_DB: path.join(root.path, "private.db"),
    })
    expect(oneOff.code, oneOff.error).toBe(0)
    expect(JSON.parse(oneOff.output).initial).toBe(before.url)
    const incompatibleStart = await client("0.0.9", index, ["service", "start"])
    expect(incompatibleStart.code).toBe(1)
    expect(incompatibleStart.error).toContain("cannot be replaced by this client")
    const duplicate = await client("0.1.1", index, ["serve", "--port", "0"], "pr", {
      ...env,
      JOLLICODE_DB: path.join(root.path, "data", "jollicode", "jollicode.db"),
    })
    expect(duplicate.code).toBe(1)
    expect(duplicate.error).toContain("Database already belongs to another service")
    expect(await Bun.file(registration).json()).toEqual(before)
    expect(owner.exitCode).toBeNull()
    expect((await api.session.get({ sessionID: session.id })).title).toBe("survives older clients")

    // The exact Promise service API and version requirements used by Desktop, with an explicitly versioned CLI.
    await Service.ensure({
      file: registration,
      ...ServiceVersion.requirements("0.1.2"),
      command: command("0.1.2", index, ["serve", "--service"]),
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    })
    const upgraded = await Bun.file(registration).json()
    expect(upgraded.version).toBe("0.1.2")
    expect(upgraded.pid).not.toBe(before.pid)
    expect(privateOwner.exitCode).toBeNull()
    expect(
      (
        await OpenCode.make({
          baseUrl: upgraded.url,
          headers: { authorization: "Basic " + btoa("opencode:fixture") },
        }).session.get({ sessionID: session.id })
      ).title,
    ).toBe("survives older clients")
    await owner.exited
    await Service.stop({ file: privateFile })
    await privateOwner.exited
    await privateError
  } finally {
    await Service.stop({ file: registration })
    if (owner.exitCode === null) owner.kill()
    await owner.exited
    await ownerError
  }
  // Three real service boots and five source CLI boots, including Windows process startup and shutdown.
}, 60_000)
