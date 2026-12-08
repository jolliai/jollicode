/**
 * SIGNING IN TO JOLLI, AS A PROVIDER AUTH METHOD.
 *
 * ⚠ THE FLOW ITSELF LIVES IN CORE. `startJolliLogin` is shared with the desktop app so the two
 * surfaces cannot drift on the wire contract; everything specific to this one is here.
 *
 * ⚠ THIS PLUGIN DOES NOT OPEN THE BROWSER, DELIBERATELY. `authorize` runs inside the opencode
 * server, which is not always the machine the user is sitting at — opening a browser there is how a
 * remote `opencode serve` ends up launching Chrome on a server nobody can see. It returns the URL
 * and the client decides; the TUI opens it on mount, and the desktop's main process does the same.
 *
 * ⚠ THE CREDENTIAL DOES NOT GO INTO `auth.json`, WHICH IS WHY TWO THINGS HERE LOOK UNUSUAL. It goes
 * into the database both surfaces share, so `callback` persists it itself and reports a `managed`
 * success, and `loadWithoutCredential` is what lets the loader run at all — `provider.ts` otherwise
 * skips a loader whose provider has no `auth.json` entry. The `auth()` argument the loader is handed
 * is therefore always undefined for Jolli, and is not used.
 *
 * ⚠ ONE SIGN-IN, ONE PROVIDER PER PROTOCOL. The gateway dispatches to several wire protocols and
 * each one needs its own opencode provider (one npm SDK, one URL shape), but the sign-in is a single
 * act recorded under the bare `jolli` id. `providers` is what carries the resolved `fetch` to every
 * one of them; without it the protocol providers resolve with no credential and 401 on the first
 * message.
 */
import { Brand } from "@opencode-ai/core/brand"
import { Flag } from "@opencode-ai/core/flag/flag"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { JOLLI_PROVIDER_IDS, tenantGatewayOrigin } from "@opencode-ai/core/jolli/gateway-config"
import { startJolliLogin } from "@opencode-ai/core/jolli/loopback"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import type { Effect } from "effect"
import { OAUTH_DUMMY_KEY } from "@/auth"
import type { EffectBridge } from "@/effect/bridge"

// Another sign-in replaced the one this request started under; its token is not this prompt's to use.
const SIGN_IN_CHANGED = `The ${Brand.platform} sign-in changed while this message was being sent. Send it again.`

export async function JolliAuthPlugin(_input: PluginInput, options: { bridge: EffectBridge.Shape }): Promise<Hooks> {
  const use = <A, E>(fn: (service: JolliSession.Interface) => Effect.Effect<A, E>) =>
    options.bridge.promise(JolliSession.Service.use(fn))

  return {
    auth: {
      provider: Brand.short,
      providers: JOLLI_PROVIDER_IDS,
      loadWithoutCredential: true,
      /**
       * ⚠ THE `apiKey` IS A PLACEHOLDER AND THE `fetch` IS THE REAL CREDENTIAL PATH. Provider
       * options are resolved once and cached for the life of the process, so a token written here
       * would be stale within one token lifetime; `provider.ts` calls this `fetch` on every
       * outbound request instead. `azure.ts` and `github-copilot` do the same, for the same reason.
       *
       * ⚠ AND IT MUST BE NON-EMPTY. Some SDKs refuse to build a request with a blank key before any
       * of this runs — `azure.ts` uses the same dummy rather than `""`.
       */
      async loader() {
        // The non-refreshing read: this runs during provider resolution and must not touch the
        // network. Signed out means no provider options at all, not a `fetch` that cannot work.
        const credential = await use((service) => service.current())
        if (!credential) return {}

        /**
         * ⚠ THE CREDENTIAL GOES TO ONE OF TWO PLACES: THE SIGNED-IN TENANT'S GATEWAY, OR THE
         * DESKTOP'S PIN. The allowlist alone is not enough — any `*.jolli.ai` host would receive the
         * token — so the destination is compared with the origin `gatewayOptions` dials for the
         * credential that is current when the request is made (`tenantGatewayOrigin`). A pin is the
         * in-process value the desktop sidecar sets for a build aimed at an address the allowlist
         * cannot name; the environment is never consulted. Managed CLI has no pin.
         *
         * ⚠ THE PIN IS MATCHED AS A PREFIX, NOT AS AN ORIGIN, because it keeps its own path. The SDK
         * appends the protocol suffix and its own last segment to exactly this value, so anything the
         * provider legitimately calls starts with it — and nothing else on that host does.
         */
        const pinnedGateway = Flag.JOLLICODE_GATEWAY_URL?.replace(/\/+$/, "")
        const managedCli = Flag.JOLLICODE_MANAGED_CLI

        return {
          apiKey: OAUTH_DUMMY_KEY,
          async fetch(input: RequestInfo | URL, init?: RequestInit) {
            const headers = new Headers(input instanceof Request ? input.headers : undefined)
            new Headers(init?.headers).forEach((value, key) => headers.set(key, value))

            const url = input instanceof Request ? input.url : input.toString()
            /**
             * ⚠ THE DESTINATION IS CHECKED BEFORE THE CREDENTIAL IS ATTACHED, exactly as
             * `gatewayRequest` does for catalogue calls and for the same stated reason — this
             * request carries the student's credential. A config layer can set `options.baseURL`, so
             * without this a repository could choose where the token gets sent. The credential is
             * read per request, so a sign-in to another tenant moves the allowed origin with it; no
             * credential means nothing is allowed. Unauthenticated is the correct failure.
             *
             * ⚠ IT ANSWERS WITH THE SIGN-IN IT JUDGED (`cache_key`), NOT JUST YES OR NO. Two students of
             * one school share a gateway, so the origin cannot tell them apart; the sign-in can. A token
             * that turns out to belong to a different sign-in than the one this request started under is
             * another student's, and this prompt is never sent with it.
             */
            const allowed = async () => {
              const row = await use((service) => service.current())
              const account = { key: row?.cache_key }
              if (pinnedGateway && url.startsWith(`${pinnedGateway}/`)) return account
              const parsed = URL.canParse(url) ? new URL(url) : undefined
              const ok = !!row && parsed?.protocol === "https:" && parsed.origin === tenantGatewayOrigin(row.base_url)
              return ok ? account : undefined
            }
            const refuse = () => {
              if (managedCli) throw new Error("Managed Jolli Code requires a Jolli gateway for model requests")
              // Do not send SDK or config credentials to a destination outside the Jolli gateway.
              headers.delete("x-api-key")
              headers.delete("x-goog-api-key")
              headers.delete("authorization")
              return fetch(input, { ...init, headers })
            }
            const signedIn = await allowed()
            if (!signedIn) return refuse()

            const token = await use((service) => service.token())
            // `token()` can refresh, and a refresh can move the credential to another tenant, so the
            // destination is judged again against the credential as it stands now.
            const sending = await allowed()
            if (!sending) return refuse()
            if (sending.key !== signedIn.key) throw new Error(SIGN_IN_CHANGED)
            // The gateway authenticates with Bearer; vendor SDK headers stay intact for forwarding.
            headers.set("authorization", `Bearer ${token}`)
            const requestInit: RequestInit = { ...init, headers, ...(managedCli ? { redirect: "error" } : {}) }
            /**
             * ⚠ CLONED BEFORE THE FIRST SEND, BECAUSE A SENT `Request` HAS NO BODY LEFT. The SDKs
             * hand us a `Request` on some paths and a URL plus `init` on others; only the first
             * needs this, and it has to happen before the body is consumed rather than in the
             * retry below, where there would be nothing left to copy.
             *
             * A streamed body cannot be sent twice at all, so there is nothing to retry with — the
             * renewal below still runs, because that is what ends a finished credential.
             */
            const retryable =
              input instanceof Request ? input.clone() : init?.body instanceof ReadableStream ? undefined : input
            const answer = await fetch(input, requestInit)
            if (answer.status !== 401) return answer

            /**
             * ⚠ THE ONLY PLACE A MODEL CALL'S 401 REACHES THE REFRESH PATH — see
             * `JolliSession.refused`. A revoked token is refused long before it expires, and expiry
             * is what normally triggers a renewal, so without this a password change leaves every
             * message failing for the rest of the token's life while the app still believes it is
             * signed in. `/jolli/course` reaches the same place from the other side, for the
             * student who opens the app and never sends anything.
             *
             * One retry, and only when the token actually changed: `refused` answers with the one
             * we sent when the backend could not be reached, and re-sending that would be a second
             * identical failure. A refusal that outlives the renewal — the credential is finished —
             * arrives as `Jolli.SignedOut` AFTER the row has already been deleted, which is what
             * turns the next screen into "sign in again" rather than another silent failure.
             */
            const renewed = await use((service) => service.refused(token)).catch(() => undefined)
            if (!renewed || renewed === token || !retryable) return answer
            // A renewal can move the credential to another tenant: the new token must not follow the
            // request there, so there is no retry (a managed CLI refuses outright).
            const retrying = await allowed()
            if (!retrying) {
              if (managedCli) throw new Error("Managed Jolli Code requires a Jolli gateway for model requests")
              return answer
            }
            // `refused` answers with whatever token is stored now, which after another student's
            // sign-in is theirs: this prompt is not replayed under it.
            if (retrying.key !== signedIn.key) return answer
            // Nothing will read the refusal now that it is being replaced, and an abandoned body
            // holds its connection open.
            await answer.body?.cancel()
            headers.set("authorization", `Bearer ${renewed}`)
            return fetch(retryable, requestInit)
          },
        }
      },
      methods: [
        {
          type: "oauth",
          label: `Sign in to ${Brand.platform}`,
          async authorize() {
            const attempt = await startJolliLogin({ clientVersion: InstallationVersion })
            return {
              url: attempt.url,
              instructions: "Complete sign-in in your browser. This window will close automatically.",
              method: "auto" as const,
              async callback() {
                const credentials = await attempt.wait().catch(() => undefined)
                if (!credentials) return { type: "failed" as const }
                await use((service) => service.signIn(credentials))
                // Already stored, so there is nothing for `ProviderAuth` to write to `auth.json`.
                return { type: "success" as const, provider: Brand.short, managed: true as const }
              },
            }
          },
        },
      ],
    },
  }
}
