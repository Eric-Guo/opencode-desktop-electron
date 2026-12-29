import pkg from "../../package.json" with { type: "json" }

// The product release is shared by both About panels and the service filename.
export const sigmaVersion = pkg.version

export function sigmaService(windows) {
  return `sigmaagents-v${sigmaVersion}-${windows ? "x64.exe" : "arm64"}`
}

// Build hosts only. The wrapper clears inherited release selection before parsing flags.
export function windowsRelease(env) {
  if (!env.SIGMA_WINDOWS_RELEASE) return ""

  if (
    env.SIGMA_WINDOWS_RELEASE !== "1" ||
    env.OPENCODE_TARGET !== "windows-x64" ||
    env.OPENCODE_CHANNEL !== "dev" ||
    env.OPENCODE_VERSION !== sigmaVersion ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(sigmaVersion) ||
    sigmaVersion.split(".").some((part) => Number(part) > 65535)
  )
    throw new Error("Expected a stable Windows x64 SigmaAgents release on the dev channel")

  return sigmaVersion
}
