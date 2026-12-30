import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { promisify } from "node:util"
import { getElectronProxyConfig, getProxyEnvironment } from "../proxy"
import { createProxySettings } from "../proxy-settings"
import type { StateStore } from "../storage/state"

// Electron and Lite elect the service before the desktop's network layer starts.
export async function managedProxy(state: StateStore, env: NodeJS.ProcessEnv) {
  const settings = createProxySettings(state)
  const inherited = getProxyEnvironment(settings.active, env)

  // Saved Manual/Direct settings win. In Default, inherited HTTP(S)/ALL routes
  // take precedence over macOS discovery. A failed lookup is not a Direct result.
  const system =
    settings.active.mode === "default" && process.platform === "darwin" && !getElectronProxyConfig(env)
      ? await promisify(execFile)("/usr/sbin/scutil", ["--proxy"], { timeout: 2000 }).then(({ stdout }) =>
          macProxyEnvironment(stdout),
        )
      : undefined

  // A shell can export NO_PROXY alone. Use the system exclusions with system
  // routes so launching from Finder produces the same service environment.
  // An explicit WebSocket proxy still needs its inherited exclusions.
  const resolved = system
    ? getProxyEnvironment(settings.active, {
        ...system,
        ws_proxy: inherited.ws_proxy,
        wss_proxy: inherited.wss_proxy,
        NO_PROXY: inherited.ws_proxy || inherited.wss_proxy ? inherited.NO_PROXY : undefined,
      })
    : inherited

  // NO_PROXY is a set of exclusions. Keep routes (including credentials) opaque.
  const bypass = resolved.no_proxy.split(",").sort().join(",")

  const environment =
    settings.active.mode === "default" ? { ...resolved, no_proxy: bypass, NO_PROXY: bypass } : resolved

  const digest = fingerprint(environment)
  const previous = state.get("opencode.proxy", "service")
  // An older owner hashed the same exclusions in insertion order.
  const legacy = previous !== null && previous !== digest && previous === fingerprint(resolved)

  const reason = settings.pending()
    ? "proxy-settings"
    : previous !== null && previous !== digest && !legacy
      ? "proxy-environment"
      : undefined

  return {
    environment,
    changed: reason !== undefined,
    reason,
    source: settings.active.mode === "default" ? (system ? "system" : "environment") : settings.active.mode,
    applied(source: "started" | "joined") {
      if (source === "joined") {
        // Migrate an exact legacy match without acknowledging any saved change.
        if (legacy && state.get("opencode.proxy", "service") === previous)
          state.set("opencode.proxy", "service", digest)

        return
      }

      if (previous === digest && !settings.pending()) return
      state.set("opencode.proxy", "service", digest)
      settings.applied()
    },
  }
}

function fingerprint(environment: Record<string, string>) {
  return createHash("sha256").update(JSON.stringify(environment)).digest("hex")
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
