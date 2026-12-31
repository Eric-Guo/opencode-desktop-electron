import { dialog } from "electron"
import { execFile, spawn, type ChildProcess } from "node:child_process"
import { liteCommands } from "./lite-commands"
import type { MenubarEntry } from "./menu"
import { nativeT } from "./translations"

export function createLiteMenuItem(current: () => boolean, root: string): () => MenubarEntry {
  // Cover the startup interval before Rune has a window to activate.
  let launcher: ChildProcess | undefined
  const windows = process.platform === "win32"
  const commands = liteCommands(process.resourcesPath, root, process.env)

  function failed() {
    if (current()) void dialog.showMessageBox({ type: "error", message: nativeT("desktop.lite.openFailed") })
  }

  function finished(code: number | null) {
    launcher = undefined

    if (code !== 0) failed()
  }

  function launch() {
    launcher = spawn(commands.launch.file, commands.launch.args, {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: commands.launch.env,
    })
    launcher.once("error", () => finished(null))
    launcher.once("exit", finished)
    launcher.unref()
  }

  return () => ({
    menu: windows ? "help" : "app",
    id: "sigma.openLite",
    after: windows ? "logs.export" : "about",
    label: nativeT("desktop.menu.openLite"),
    enabled: current,
    run() {
      if (!current()) return

      // Lite can start independently or remain open across an Electron restart.
      const options = { env: commands.focus.env, timeout: 3000, windowsHide: true }
      execFile(commands.focus.file, ["focus-lite"], options, (error, output) => {
        if (!current()) return

        if (error) return failed()

        const status = output.trim()

        if (status === "focused" || (windows && status === "background") || launcher) return

        if (status !== "absent") return failed()
        launch()
      })
    },
  })
}
