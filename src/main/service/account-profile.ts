import { existsSync } from "node:fs"
import path from "node:path"

// The original profile keeps the standalone CLI history. After an explicit
// reset, both desktop launchers use a separate profile and service home.
export function accountDesktop(base: string) {
  const accounts = path.join(base, "accounts")
  return existsSync(accounts) ? path.join(accounts, "active") : base
}
