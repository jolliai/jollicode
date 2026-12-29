import { confirm, isCancel } from "@clack/prompts"
import { OpenCode } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { ProjectTrustText } from "@opencode/util/project-trust-text"
import { Effect, Option } from "effect"
import { stat } from "node:fs/promises"
import path from "node:path"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ManagedLauncher } from "../../services/managed-launcher"
import { ServerConnection } from "../../services/server-connection"
import { requireInteractive } from "../../ui/prompt"

export default Runtime.handler(
  Commands.commands.trust,
  Effect.fn("cli.trust")(function* (input) {
    if (input.yes && input.revoke) return yield* Effect.fail(new Error("Use either --yes or --revoke."))
    if (ManagedLauncher.requested())
      return yield* Effect.fail(new Error("Project trust is unavailable in managed mode."))
    const directory = path.resolve(Option.getOrElse(input.directory, () => process.cwd()))
    const folder = ProjectTrustText.printable(directory)
    if (
      !(yield* Effect.promise(() =>
        stat(directory).then(
          (info) => info.isDirectory(),
          () => false,
        ),
      ))
    )
      return yield* Effect.fail(new Error(`Not a directory: ${folder}`))
    const { endpoint, interactiveTrust } = yield* ServerConnection.resolve({
      autostart: false,
      interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    })
    const api = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }).experimental.projectTrust
    const location = { directory }
    if (input.revoke) {
      yield* request(() => api.revoke({ location }))
      console.log("Trust removed. This does not undo anything the project has already run.")
      return
    }
    const report = (yield* request(() => api.get({ location }))).data
    if (!report.available)
      return yield* Effect.fail(new Error("Project trust requires the server password and an unmanaged project."))
    if (report.problem || !report.fingerprint)
      return yield* Effect.fail(
        new Error("Cannot check project files or saved decisions. The project remains restricted."),
      )
    const fingerprint = report.fingerprint
    if (report.state !== "restricted" && report.active === "restricted") {
      yield* request(() => api.decide({ location, fingerprint, decision: "trusted" }))
      return console.log("Project reopened.")
    }
    if (report.state === "plain") return console.log("Nothing in this project needs your trust.")
    console.log(`Fingerprint: ${fingerprint}`)
    if (report.active === "trusted") return console.log("This project is already trusted.")
    console.log(`Project configuration in ${folder}`)
    for (const item of report.items)
      console.log(ProjectTrustText.printable(`  ${item.kind}  ${item.path}${item.detail ? "  " + item.detail : ""}`))
    yield* requireInteractive("Project remains restricted. Run jollicode trust in a local interactive terminal.")
    const answer =
      input.yes ||
      (yield* Effect.promise(() =>
        confirm({ message: "Allow this project to run its own code?", initialValue: false }),
      ))
    if (isCancel(answer)) return
    if (!answer) {
      yield* request(() => api.decide({ location, fingerprint, decision: "declined" }))
      return console.log("Project remains restricted.")
    }
    if (!interactiveTrust)
      return yield* Effect.fail(
        new Error("Run jollicode trust in a local interactive terminal to approve this project."),
      )
    yield* request(() => interactiveTrust({ location, fingerprint, decision: "trusted" }))
    if ((yield* request(() => api.get({ location }))).data.state !== "trusted")
      return console.log(
        "Approval saved, but the project remains restricted. The server may have been started with another --trust-fingerprint.",
      )
    console.log("Project trusted.")
  }),
)

// Keep the server's explanation instead of the generic failure of Effect.tryPromise.
function request<A>(run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })
}
