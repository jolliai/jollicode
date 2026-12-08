import { main } from "../../src/cli/main"

// Test-only, never bundled: gives the subprocess tier upstream provider behaviour so its `test`
// provider is reachable. Tests of the lock itself pass `product: true` to spawn src/index.ts instead.
await main({ lockdown: false })
