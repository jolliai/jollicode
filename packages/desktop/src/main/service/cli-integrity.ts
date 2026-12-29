export * as CliIntegrity from "./cli-integrity"

import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { chmod, copyFile, mkdir, mkdtemp, open, readdir, rename, rm } from "node:fs/promises"
import path from "node:path"

/** The bundled bytes are the trust anchor; cached version strings never authorize an executable. */
export async function stage(source: string, destination: string) {
  const expected = await hash(source)

  const verify = async () => {
    await removeDisplaced(destination)

    const current = await hash(destination).catch((cause: unknown) => {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined
      throw cause
    })

    if (current === expected) return

    await mkdir(path.dirname(destination), { recursive: true })
    const directory = await mkdtemp(path.join(path.dirname(destination), ".stage-"))
    const temporary = path.join(directory, path.basename(destination))

    try {
      await copyFile(source, temporary, constants.COPYFILE_EXCL)

      if ((await hash(temporary)) !== expected) throw new Error("CLI_INTEGRITY_MISMATCH")

      if (process.platform !== "win32") await chmod(temporary, 0o755)
      await rename(temporary, destination).catch(async (cause: unknown) => {
        // Windows will not replace an executable a running process maps, such as a background service reused from
        // this profile, but it lets that file be renamed. Move it aside; a later verification deletes it.
        if (process.platform !== "win32" || !inUse(cause)) throw cause
        await rename(destination, `${destination}.${randomUUID()}.old`)
        await rename(temporary, destination)
      })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }

    if ((await hash(destination)) !== expected) throw new Error("CLI_INTEGRITY_MISMATCH")
  }

  // Boot and reconnect can resolve the CLI concurrently. Share that verification, but never keep a
  // successful result: file timestamps and identity are not proof that its bytes remain unchanged.
  let pending: Promise<void> | undefined

  const validate = () => {
    if (pending) return pending
    pending = verify().finally(() => {
      pending = undefined
    })

    return pending
  }

  await validate()

  return validate
}

async function removeDisplaced(destination: string) {
  const directory = path.dirname(destination)
  const prefix = `${path.basename(destination)}.`
  const names = await readdir(directory).catch(() => [])

  // A copy still running cannot be deleted yet; the next verification tries again.
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name.endsWith(".old"))
      .map((name) => rm(path.join(directory, name), { force: true }).catch(() => undefined)),
  )
}

function inUse(cause: unknown) {
  return cause instanceof Error && "code" in cause && (cause.code === "EPERM" || cause.code === "EACCES")
}

async function hash(file: string) {
  const handle = await open(file, "r")

  try {
    const digest = createHash("sha256")
    // Cold startup reads the bundle, the temporary copy and the published CLI.
    // Reuse the same pages for each read instead of allocating the full file's worth of buffers.
    const buffer = Buffer.allocUnsafe(4 * 1024 * 1024)

    while (true) {
      const read = await handle.read(buffer)

      if (read.bytesRead === 0) return digest.digest("hex")
      digest.update(buffer.subarray(0, read.bytesRead))
    }
  } finally {
    await handle.close()
  }
}
