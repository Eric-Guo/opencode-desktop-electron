import { homedir } from "node:os"
import path from "node:path"
import { getProxyEnvironment } from "../proxy"

export function liteCommands(resources: string, root: string, env: NodeJS.ProcessEnv) {
  const windows = process.platform === "win32"
  const directory = path.join(resources, "sigma-lite")
  const base = windows
    ? {
        SystemRoot: env.SystemRoot,
        PATH: env.SystemRoot && path.join(env.SystemRoot, "System32"),
        HOME: homedir(),
        USERPROFILE: homedir(),
        APPDATA: env.APPDATA,
        LOCALAPPDATA: env.LOCALAPPDATA,
        TEMP: env.TEMP,
        TMP: env.TMP,
      }
    : { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }

  return {
    focus: {
      file: path.join(directory, windows ? "sigma-windows.exe" : "sigma-mac"),
      env: base,
    },
    // Full has already enrolled. The standalone macOS script clears the proxy
    // routes, which makes Lite try to retire Full's active service.
    launch: {
      file: path.join(directory, windows ? "node.exe" : "node"),
      args: [path.join(directory, "sigma-lite.mjs"), root],
      env: {
        ...base,
        ...(!windows && { TMPDIR: path.join(root, "cache"), LANG: "en_US.UTF-8", SHELL: "/bin/sh" }),
        ...getProxyEnvironment({ mode: "default" }, env),
      },
    },
  }
}
