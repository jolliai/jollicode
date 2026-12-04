import { Effect, Schema } from "effect"
import { Service } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { InteractivePrompt } from "@opencode/server/interactive-prompt"
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import path from "node:path"
import { Standalone } from "../../src/services/standalone"

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const endpoint = yield* Standalone.start({
        command: process.argv[2]
          ? [process.argv[2], "serve"]
          : [process.execPath, path.join(import.meta.dir, "../../src/index.ts"), "serve"],
        interactive: true,
      })
      yield* Effect.promise(async () => {
        const directory = process.env.OPENCODE_TEST_HOME
        assert.ok(directory)
        const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
        const session = await client.session.create({ location: { directory } })
        const input = { sessionID: session.id, id: "msg_trusted", text: "课程 café", resume: false }
        assert.ok(endpoint.interactivePrompt)
        await endpoint.interactivePrompt(input)
        const ordinary = { ...input, id: "msg_ordinary", metadata: { origin: "interactive" } }
        await client.session.prompt(ordinary)
        await endpoint.interactivePrompt(ordinary)
        await assert.rejects(
          client.session.prompt(
            { ...input, id: "msg_forged" },
            {
              headers: { [InteractivePrompt.header]: "0".repeat(64) },
            },
          ),
          /Could not verify interactive prompt/,
        )
        assert.ok(endpoint.interactiveCommand)
        const commandArgs = "课程 🧪 café"
        const command = {
          sessionID: session.id,
          name: "review",
          text: commandArgs,
          experimental: { messageID: "msg_signed_review" },
        }
        await endpoint.interactiveCommand(command)
        await client.session.command({ ...command, text: "Retry must not replace the first command" })
        await assert.rejects(
          endpoint.interactiveCommand({ ...command, experimental: undefined }),
          /Could not verify interactive command/,
        )
        await assert.rejects(
          client.session.command(
            { ...command, experimental: { messageID: "msg_forged_command" } },
            { headers: { [InteractivePrompt.header]: "0".repeat(64) } },
          ),
          /Could not verify interactive command/,
        )
        assert.ok(process.env.JOLLICODE_DB)
        using db = new Database(process.env.JOLLICODE_DB, { readonly: true })
        assert.deepEqual(
          db
            .query("SELECT message_id, origin FROM session_admission WHERE session_id = ? ORDER BY sequence")
            .all(session.id),
          [
            { message_id: "msg_trusted", origin: "interactive" },
            { message_id: "msg_ordinary", origin: "unknown" },
            { message_id: "msg_signed_review", origin: "interactive" },
          ],
        )
        const record = db
          .query<{ proof: string; text: string }, []>(
            `
            SELECT a.command AS proof,
                   COALESCE(json_extract(i.payload, '$.text'), json_extract(m.data, '$.text')) AS text
            FROM session_admission a
            LEFT JOIN session_inbox i ON i.id = a.message_id
            LEFT JOIN session_message m ON m.id = a.message_id
            WHERE a.message_id = 'msg_signed_review'
          `,
          )
          .get()
        assert.ok(record)
        const proof = Schema.decodeUnknownSync(
          Schema.fromJsonString(
            Schema.Struct({
              name: Schema.String,
              ranges: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
            }),
          ),
        )(record.proof)
        assert.equal(proof.name, "review")
        assert.ok(proof.ranges.length > 1)
        assert.deepEqual(
          proof.ranges.map(([start, end]) => record.text.slice(start, end)),
          proof.ranges.map(() => commandArgs),
        )
        const response = await fetch(new URL("/api/info", endpoint.url), { headers: Service.headers(endpoint) })
        console.log(`STANDALONE_READY ${endpoint.pid} ${endpoint.url} ${response.status}`)
      })
      return yield* Effect.never
    }),
  ),
)
