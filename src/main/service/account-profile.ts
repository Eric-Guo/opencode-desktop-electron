import { existsSync } from "node:fs"
import path from "node:path"

// Both launchers keep sign-in, withdrawal and service ownership in the active
// directory even when the employee resumes the original workspace.
export function accountDesktop(base: string) {
  const accounts = path.join(base, "accounts")
  return existsSync(accounts) ? path.join(accounts, "active") : base
}
