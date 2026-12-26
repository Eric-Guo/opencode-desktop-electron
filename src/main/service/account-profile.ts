import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { desktopOwner, enrollment, workspaceRoot } from "@opencode/thape/managed"

// Both launchers keep sign-in, withdrawal and service ownership in the active
// directory even when the employee resumes a saved workspace.
export function accountDesktop(base: string) {
  const accounts = path.join(base, "accounts")
  return existsSync(accounts) ? path.join(accounts, "active") : base
}

// The live grant uses the current enrollment scope. Lite's saved UI state
// and the service database follow the employee's persistent workspace.
export function accountProfile(root: string, adapter: string, packaged: boolean) {
  const workspace = packaged ? workspaceRoot(root) : root
  const isolated = packaged && path.basename(path.resolve(workspace, "../..")) === "accounts"
  const home = !packaged ? root : isolated ? path.join(workspace, "home") : homedir()
  const owner = enrollment(root, adapter, home)
  if (!owner) return

  const scope = workspace === root ? owner.scope : desktopOwner(path.join(workspace, "owner")).scope
  return { owner, workspace, home, isolated, liteHome: path.join(workspace, "lite-" + scope) }
}
