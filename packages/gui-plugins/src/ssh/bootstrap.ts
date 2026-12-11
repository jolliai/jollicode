import { Brand } from "@opencode/util/brand"
import { Effect, Option, Schema } from "effect"
import { parseTarget, runSsh, sshArgs, SshFailure } from "./command"
import { RemoteCli } from "./remote-cli"

export { binaryPath } from "./remote-cli"

// Use commands supported by released V2 CLIs. The registration is the service's
// complete private discovery contract; no remote Python/Node runtime is needed.
const registrationScript = `status=$("$cli" service status) || exit 0
if [ "$status" = stopped ]; then exit 0; fi
printf 'OPENCODE_SSH_STATUS=%s\\n' "$status"
state="\${XDG_STATE_HOME:-$HOME/.local/state}"
for file in "$state"/${Brand.bin}/service*.json "$state"/opencode/service*.json; do
  if [ ! -f "$file" ]; then continue; fi
  printf 'OPENCODE_SSH_REGISTRATION_BEGIN\\n'
  cat "$file"
  printf '\\nOPENCODE_SSH_REGISTRATION_END\\n'
done
`

export const discoverScript = `set -eu
${RemoteCli.discoverScript({ fromPath: true, cache: { directory: ".opencode/desktop-ssh", prefix: "0.0.0-beta-" } })}
if [ -z "$cli" ]; then exit 0; fi
${registrationScript}`

export function startScript(command: string, replace = false) {
  return `set -eu
cli=${command}
"$cli" service ${replace ? "restart" : "start"}
${registrationScript}`
}

const Registration = Schema.fromJsonString(
  Schema.Struct({
    url: Schema.String,
    password: Schema.String,
    version: Schema.String,
    pid: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
)

export function parseRegistration(output: string) {
  const status = output
    .split(/\r?\n/)
    .findLast((line) => line.startsWith("OPENCODE_SSH_STATUS="))
    ?.slice("OPENCODE_SSH_STATUS=".length)

  if (!status) return undefined

  for (const match of output.matchAll(
    /OPENCODE_SSH_REGISTRATION_BEGIN\r?\n([\s\S]*?)\r?\nOPENCODE_SSH_REGISTRATION_END/g,
  )) {
    const result = Schema.decodeUnknownOption(Registration)(match[1])

    if (Option.isSome(result) && result.value.url === status) return result.value
  }

  return undefined
}

function connectionAddress(address: string, password: string) {
  const url = new URL(address)

  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "0.0.0.0", "[::]", "[::1]"].includes(url.hostname))
    throw new SshFailure("service")

  return {
    host: url.hostname === "[::1]" ? "[::1]" : "127.0.0.1",
    port: Number(url.port || 80),
    password,
  }
}

export const bootstrap = Effect.fn("Ssh.bootstrap")(function* (input: {
  target: ReturnType<typeof parseTarget>
  version: string
  development?: boolean
  env: NodeJS.ProcessEnv
  replace?: boolean
}) {
  const run = (script: string) =>
    runSsh({
      args: [...sshArgs(input.target), input.target.host, "sh -l -s"],
      env: input.env,
      stdin: script,
    })

  const discovered = yield* run(discoverScript)
  const registered = parseRegistration(discovered)

  if (registered && (input.development || registered.version === input.version))
    return yield* Effect.try({
      try: () => connectionAddress(registered.url, registered.password),
      catch: SshFailure.from,
    })

  if (registered && !input.replace) return yield* Effect.fail(new SshFailure("version", registered.version))
  const cached = yield* Effect.try({ try: () => RemoteCli.binaryPath(input.version), catch: SshFailure.from })

  // Desktop's private copy wins even when the user's global CLI has another version.
  const staged = RemoteCli.parseVersion(yield* run(RemoteCli.versionScript(`"${cached}"`))) === input.version

  const installed = discovered.split(/\r?\n/)[0]?.trim() ?? ""

  const version =
    !staged && installed
      ? RemoteCli.parseVersion(yield* run(RemoteCli.versionScript(RemoteCli.quote(installed))))
      : null

  // Source builds may use an existing remote CLI without requesting an unpublished source version.
  const reusable = !!version && (version === input.version || !!input.development)

  if (!staged && !reusable) {
    if (input.version === "local") return yield* Effect.fail(new SshFailure("unpublished", input.version))

    yield* run(RemoteCli.installScript(input.version)).pipe(
      Effect.mapError((error) =>
        error.code === "connection"
          ? new SshFailure(
              error.detail.includes(`Release cli-v${input.version} not found`) ? "unpublished" : "install",
              error.detail,
            )
          : error,
      ),
    )
  }

  const registration = parseRegistration(
    yield* run(startScript(reusable ? RemoteCli.quote(installed) : `"${cached}"`, input.replace)),
  )

  if (!registration) return yield* Effect.fail(new SshFailure("service"))

  if (!input.development && registration.version !== input.version)
    return yield* Effect.fail(new SshFailure("version", registration.version))

  return yield* Effect.try({
    try: () => connectionAddress(registration.url, registration.password),
    catch: SshFailure.from,
  })
})
