import { main } from "./cli/main"

// The shipped entry is always locked; only the test tier calls `main` with `false`.
await main({ lockdown: true })
