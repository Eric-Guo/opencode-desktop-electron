import { lstatSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { desktopOwner, enrollment, workspaceRoot } from "@opencode/thape/managed"

// Both launchers keep sign-in, withdrawal and service ownership in the active
// directory even when the employee resumes a saved workspace.
export function accountDesktop(base: string) {
  const accounts = path.join(base, "accounts")
  const stat = lstatSync(accounts, { throwIfNoEntry: false })

  if (!stat) return base

  if (!stat.isDirectory()) throw new Error("Invalid accounts directory")

  return path.join(accounts, "active")
}

// The live grant uses the current enrollment scope. Lite's saved UI state
// and the service database follow the employee's persistent workspace.
export function accountProfile(root: string, adapter: string, packaged: boolean) {
  // First use can precede even the desktop directory. A missing leaf under
  // a redirected profile is not a clean installation.
  if (packaged && !lstatSync(root, { throwIfNoEntry: false })) {
    let parent = path.dirname(root)

    while (path.dirname(parent) !== parent && !lstatSync(parent, { throwIfNoEntry: false }))
      parent = path.dirname(parent)

    if (realpathSync(parent) !== parent) throw new Error("Invalid desktop path")

    return
  }

  const workspace = packaged ? workspaceRoot(root) : root
  const isolated = packaged && path.basename(path.resolve(workspace, "../..")) === "accounts"
  const home = !packaged ? root : isolated ? path.join(workspace, "home") : homedir()
  const owner = enrollment(root, adapter, home)

  if (!owner) return

  const scope = workspace === root ? owner.scope : desktopOwner(path.join(workspace, "owner")).scope

  return { owner, workspace, home, isolated, liteHome: path.join(workspace, "lite-" + scope) }
}
