import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { promisify } from "node:util"
import { getElectronProxyConfig, getProxyEnvironment } from "../proxy"
import { createProxySettings } from "../proxy-settings"
import type { StateStore } from "../storage/state"

// Electron and Lite elect the service before the desktop's network layer starts.
export async function managedProxy(state: StateStore, env: NodeJS.ProcessEnv) {
  const settings = createProxySettings(state)
  const system =
    settings.active.mode === "default" && process.platform === "darwin" && !getElectronProxyConfig(env)
      ? await promisify(execFile)("/usr/sbin/scutil", ["--proxy"], { timeout: 2000 })
          .then(({ stdout }) => macProxyEnvironment(stdout))
          .catch(() => undefined)
      : undefined
  const environment = getProxyEnvironment(
    settings.active,
    system ? { ...env, ...system, no_proxy: [env.no_proxy, system.no_proxy].join(",") } : env,
  )

  // A service can outlive the desktop. Detect changes without persisting inherited proxy URLs.
  const digest = createHash("sha256").update(JSON.stringify(environment)).digest("hex")
  const previous = state.get("opencode.proxy", "service")
  return {
    environment,
    changed: settings.pending() || (previous !== null && previous !== digest),
    applied() {
      if (previous === digest && !settings.pending()) return
      state.set("opencode.proxy", "service", digest)
      settings.applied()
    },
  }
}

export function macProxyEnvironment(text: string) {
  const fields = new Map<string, string>()
  for (const line of text.split("\n")) {
    const entry = line.trim().split(" : ")
    if (entry.length === 2) fields.set(entry[0], entry[1])
  }
  const result: Record<string, string> = {}
  for (const scheme of ["HTTP", "HTTPS", "SOCKS"]) {
    if (fields.get(scheme + "Enable") !== "1") continue
    const host = fields.get(scheme + "Proxy")
    const port = Number(fields.get(scheme + "Port"))
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue
    const address = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host
    const socks = scheme === "SOCKS"
    result[socks ? "all_proxy" : scheme.toLowerCase() + "_proxy"] =
      (socks ? "socks5://" : "http://") + address + ":" + port
  }
  const exceptions = text.match(/ExceptionsList\s*:\s*<array>\s*\{([^}]*)\}/)?.[1]
  if (exceptions)
    result.no_proxy = Array.from(exceptions.matchAll(/^\s*\d+\s*:\s*(.+)$/gm), (match) => match[1].trim()).join(",")
  return result
}
