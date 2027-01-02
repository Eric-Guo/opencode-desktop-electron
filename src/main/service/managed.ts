import { createHash, randomUUID } from "node:crypto"
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { desktopStartupBundle } from "@opencode/app/i18n/desktop-native"
import {
  CredentialStoreError,
  credential,
  desktopOwner,
  instancePassword,
  logoutEnrollment,
  serviceConfig,
} from "@opencode/thape/managed"
import { DesktopAuthError, desktopEmployee } from "@opencode/thape/sso"
import {
  VerificationError,
  previousRegistration,
  ready,
  registration,
  privateRelay,
  snapshot,
} from "@opencode/thape/desktop-client"
import { Option, Predicate, Schema } from "effect"
import { spawnServiceContender } from "../../../../client/src/service-contender"
import { ownerAlive } from "../../../../client/src/service-provenance"
import { Flock } from "../../../../util/src/flock"
import { legacyAccountPath } from "../lifecycle/upgrade"
import { signInLog, writeDiagnostic } from "../lifecycle/sign-in-log"
import { sigmaService } from "../../shared/sigma.mjs"
import { accountDesktop, accountProfile } from "./account-profile"
import { openDatabase } from "../storage/database"
import { createStateStore } from "../storage/state"
import { windowsLaunch } from "./windows-launch"
import { managedProxy } from "./managed-proxy"
import { managedRuntime, type Runtime } from "./managed-runtime"

export { accountDesktop }

export { WithdrawalError } from "@opencode/thape/managed"

const diagnosticCodes = new Set([
  "ABORT_ERR",
  "EACCES",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOENT",
  "EPERM",
  "EPIPE",
  "ETIMEDOUT",
])

const diagnosticError = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Schema.optional(Schema.Union([Schema.String, Schema.Int])),
    httpStatus: Schema.optional(Schema.Number),
  }),
)

// Only record known diagnostics. Exceptions can contain command arguments or grant payloads.
export function liteLog(root: string, event: string, phase: string, cause?: unknown) {
  writeDiagnostic(root, "lite.log", { pid: process.pid, event, phase, ...verificationDetails(cause) })
}

export function verificationDetails(cause?: unknown) {
  const failure = cause instanceof VerificationError ? cause : undefined
  const error = failure ? failure.cause : cause
  const details = error instanceof Error ? Option.getOrUndefined(diagnosticError(error)) : undefined

  return {
    check: failure?.check,
    elapsedMs: failure?.elapsedMs,
    status: details?.httpStatus,
    code: Predicate.isString(details?.code) && diagnosticCodes.has(details.code) ? details.code : undefined,
    exitCode: Predicate.isNumber(details?.code) ? details.code : undefined,
    location: error instanceof Error ? error.stack?.match(/(?:sigma-lite|managed)\.mjs:\d+:\d+/)?.[0] : undefined,
  }
}

export class LegacyServiceActiveError extends Error {}

export function authenticationMessage(error?: Error) {
  if (error instanceof DesktopAuthError) return `desktop.auth.${error.reason}` as const

  if (error instanceof CredentialStoreError) return "desktop.auth.storage"

  if (error instanceof LegacyServiceActiveError) return "desktop.startup.legacy"

  return "desktop.startup.failed"
}

export function liteRecovery(error: Error) {
  return desktopStartupBundle([Intl.DateTimeFormat().resolvedOptions().locale]).messages[authenticationMessage(error)]
}

// Both Electron and Lite compile this value into their own supervisor.
// A receipt cannot opt in to release mode or select its own trusted version.
declare const __SIGMA_WINDOWS_RELEASE__: string

const release = typeof __SIGMA_WINDOWS_RELEASE__ === "undefined" ? "" : __SIGMA_WINDOWS_RELEASE__

const windows = process.platform === "win32"

const host = "127.0.0.1"

const binary = Schema.Struct({ path: Schema.String, sha256: Schema.String })

const receipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.NonEmptyString,
      runtime: Schema.optional(binary),
      target: Schema.optional(Schema.String),
      appID: Schema.optional(Schema.String),
      service: binary,
      adapter: binary,
    }),
  ),
)

function digest(file: string, buffer: Buffer) {
  const hash = createHash("sha256")
  const fd = openSync(file, "r")

  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null)

      if (count === 0) return hash.digest("hex")
      hash.update(buffer.subarray(0, count))
    }
  } finally {
    closeSync(fd)
  }
}

export function staged(directory: string) {
  const manifest = receipt(readFileSync(path.join(directory, "lite-build.json"), "utf8"))

  if (
    (release || manifest.runtime) &&
    (!manifest.runtime ||
      manifest.appID !== "ai.opencode.desktop" ||
      manifest.target !== process.platform + "-" + process.arch ||
      (release
        ? manifest.target !== "win32-x64" || manifest.version !== release
        : !/^0\.0\.0-dev-\d+(?:\.\d+)?$/.test(manifest.version)))
  )
    throw new Error("Incompatible managed desktop build")

  const build = {
    packaged: !!manifest.runtime,
    version: manifest.version,
    adapter: { ...manifest.adapter, path: path.resolve(directory, manifest.adapter.path) },
    service: { ...manifest.service, path: path.resolve(directory, manifest.service.path) },
  }

  if (
    build.adapter.path !== path.join(directory, windows ? "sigma-windows.exe" : "sigma-mac") ||
    build.service.path !== path.join(directory, "..", build.packaged ? sigmaService(windows) : "opencode-cli")
  )
    throw new Error("Invalid managed stage")

  const buffer = Buffer.allocUnsafe(256 * 1024)

  for (const file of [build.adapter, build.service]) {
    if (realpathSync(file.path) !== file.path || digest(file.path, buffer) !== file.sha256)
      throw new Error("Managed build changed")
  }

  return build
}

export function windowsEnvironment(root: string, home = root) {
  const system = process.env.SystemRoot

  if (!system) throw new Error("Windows system directory unavailable")

  return {
    SystemRoot: system,
    PATH: path.join(system, "System32"),
    USERPROFILE: home,
    APPDATA: path.join(root, "config"),
    LOCALAPPDATA: path.join(root, "data"),
    TEMP: path.join(root, "cache"),
    TMP: path.join(root, "cache"),
  }
}

export function logout(root: string, directory: string) {
  const build = staged(directory)
  logoutEnrollment(root, build.adapter.path, undefined, build.packaged)
}

export async function resetAccount(base: string, directory: string) {
  const build = staged(directory)

  if (!build.packaged) throw new Error("Account reset requires a packaged desktop")
  const desktop = accountDesktop(base)
  const root = path.join(desktop, "managed")
  mkdirSync(desktop, { recursive: true, mode: 0o700 })

  if (!windows) mkdirSync(root, { recursive: true, mode: 0o700 })
  logoutEnrollment(root, build.adapter.path, undefined, true)

  // A background service can outlive both windows. Let withdrawal stop it
  // before moving its registration, runtime and database together.
  const file = path.join(root, "state/opencode/service-eric_dev.json")
  const info = existsSync(file) ? registration(readFileSync(file, "utf8")) : undefined
  const until = Date.now() + 30000

  while (info && (await ownerAlive(info)) !== false) {
    if (Date.now() >= until) throw new Error("Managed service still running")
    await setTimeout(250)
  }

  const accounts = path.join(base, "accounts")

  if (desktop !== base) renameSync(desktop, path.join(accounts, randomUUID()))
  mkdirSync(path.join(accounts, "active"), { recursive: true, mode: 0o700 })
}

export async function checkPreviousService(root: string, home: string) {
  // Previous CLI releases do not participate in the shared database lock.
  // Check on attach, not just at enrollment, including a Lite-first launch.
  const previous = path.join(home, ".local/state/opencode/service-eric_dev.json")

  if (existsSync(previous)) {
    const info = previousRegistration(readFileSync(previous, "utf8"))

    if ((await ownerAlive(info)) !== false) {
      signInLog(root, "legacy-service-active")
      throw new LegacyServiceActiveError("Stop the previous desktop service before upgrading")
    }
  }
}

// Only selection can request the account host. A rejected credential or
// unavailable owner later in attach must never fall back to sign-in.
export class AccountRequired extends Error {}

export async function attach(
  root: string,
  directory: string,
  fetchEmployee: Parameters<typeof desktopEmployee>[1] = fetch,
) {
  const build = staged(directory)

  const profile = accountProfile(root, build.adapter.path, build.packaged)

  if (build.packaged && (legacyAccountPath(path.dirname(root), build.adapter.path) || !profile)) {
    // Logout retains the binding. Check retained metadata before handing
    // either an empty profile or a legacy account to the account host.
    const file = path.join(root, "owner")
    const seal = lstatSync(path.join(root, "legacy-closed"), { throwIfNoEntry: false })

    if (seal && (!seal.isFile() || seal.nlink !== 1 || seal.size !== 0)) throw new Error("Invalid logout seal")

    if (!profile && lstatSync(file, { throwIfNoEntry: false })) desktopOwner(file)

    if (lstatSync(path.join(root, "config/opencode/service-eric_dev.json"), { throwIfNoEntry: false }))
      serviceConfig(root)

    throw new AccountRequired()
  }

  if (!profile) throw new DesktopAuthError("rejected")
  const owner = profile.owner
  const token = credential(build.adapter.path, "read", owner.id)

  const employee = await desktopEmployee(token, fetchEmployee).catch((error) => {
    if (error instanceof DesktopAuthError && error.reason !== "unavailable") owner.retire(build.adapter.path)
    throw error
  })

  if (employee.subject !== owner.subject) {
    owner.retire(build.adapter.path)
    throw new DesktopAuthError("mismatch")
  }

  if (build.packaged) {
    await checkPreviousService(root, profile.home)
    const database = lstatSync(owner.database, { throwIfNoEntry: false })

    if (database && (!database.isFile() || database.nlink > 1)) throw new Error("Invalid desktop database")
    signInLog(root, profile.isolated ? "isolated-history" : "shared-history")
  }

  const file = path.join(root, "state/opencode/service-eric_dev.json")

  const config = serviceConfig(root)

  mkdirSync(path.join(root, "cache"), { recursive: true, mode: 0o700 })
  // Cold startup includes copying and verifying the service, starting Node
  // and opening the existing history. Never extend an active grant for this.
  const start = Date.now()

  const contender = (runtime: Runtime, environment: Record<string, string>) => {
    mkdirSync(path.dirname(owner.lease), { recursive: true, mode: 0o700 })

    const env = {
      ...Object.fromEntries(Object.keys(process.env).map((key) => [key, undefined])),
      ...environment,
      // location.get defaults to the service home. Keep 7777's existing
      // project path independent of which client wins election.
      HOME: profile.home,
      ...(windows
        ? windowsEnvironment(root, profile.home)
        : { SHELL: "/bin/sh", PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }),
      TMPDIR: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_DATA_HOME: path.join(profile.workspace, "data"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      OPENCODE_CONFIG_DEFAULTS_DIR:
        (build.packaged && process.env.OPENCODE_CONFIG_DEFAULTS_DIR) || path.join(directory, "../thape-config"),
      OPENCODE_CLIENT: "desktop",
      OPENCODE_DISABLE_EMBEDDED_WEB_UI: "true",
      SIGMA_LITE_ROOT: root,
      SIGMA_LITE_ENROLLMENT: owner.id,
    }

    const args = ["serve", owner.lease, runtime.binary]
    const attempt = spawnServiceContender(runtime.adapter, args, env, windows ? "pipe" : "ignore")

    return { ...attempt, launched: windows ? windowsLaunch(attempt.child.stdout) : undefined }
  }

  const attempts: ReturnType<typeof contender>[] = []
  const retire = new Set<string>()
  let runtime: Runtime | undefined

  const userData = build.packaged ? path.dirname(profile.workspace) : path.join(root, "desktop")

  // Simultaneous first launches must not race WAL setup and schema migration.
  const database = await Flock.withLock(
    "sigma-drafts",
    async () => openDatabase(path.join(userData, "drafts.sqlite")),
    { dir: path.join(root, "cache"), staleMs: 10000, timeoutMs: 20000 },
  )

  const state = createStateStore(database.db)

  try {
    const proxy = await managedProxy(state, process.env)
    const previous = proxy.changed ? snapshot(file) : undefined

    while (Date.now() - start < 60_000 && owner.current()) {
      const original = snapshot(file)
      const info = original && registration(original)
      const attempt = attempts.at(-1)

      if (attempt?.error() || (attempt?.exited() && (attempt.child.exitCode || attempt.child.signalCode))) {
        signInLog(root, "service-exited")
        throw new Error("Managed startup failed")
      }

      if (info && (await ownerAlive(info)) !== false) {
        if (info.url !== "http://" + host + ":" + config.port) throw new Error("Incompatible managed service")

        if (info.version !== build.version || original === previous) {
          if (!build.packaged && info.version !== build.version) throw new Error("Incompatible managed service")

          if (Date.now() - start >= 20_000) break
          // Ask this instance to retire only when the usual peer, job and
          // execution checks allow it. Never authenticate to an older image.
          const marker = path.join(root, "retire-" + info.id)

          if (!retire.has(marker)) {
            writeFileSync(marker, "", { mode: 0o600 })
            retire.add(marker)
            writeDiagnostic(root, "sign-in.log", {
              event: "service-retiring",
              reason: info.version !== build.version ? "version" : proxy.reason,
            })
          }

          await setTimeout(250)
          continue
        }

        if (!runtime) signInLog(root, "service-found")
        runtime ??= await managedRuntime(root, build, false)
        const binding = () => owner.current() && snapshot(file) === original

        const connection = await ready(
          info,
          config.port,
          runtime.binary,
          build.adapter.path,
          owner,
          binding,
          instancePassword(token, info.id),
          (event) => signInLog(root, event),
        )

        if (connection) {
          // macOS execs in place. On Windows the lease helper starts a separate child.
          const started = attempt?.launched ? await attempt.launched(info) : !windows && attempt?.child.pid === info.pid

          if (windows && !binding()) {
            connection.close()
            throw new VerificationError("owner")
          }

          proxy.applied(started ? "started" : "joined")

          return {
            ...connection,
            user: employee.user,
            siteSso: () => token,
            home: profile.home,
            liteHome: profile.liteHome,
          }
        }
      } else if (!attempt || (attempt.exited() && attempts.length < 2)) {
        if (!runtime) signInLog(root, "service-staging")
        runtime ??= await managedRuntime(root, build, true)

        if (owner.current()) {
          writeDiagnostic(root, "sign-in.log", {
            event: "service-starting",
            proxySource: proxy.source,
            proxyBypassCount: proxy.environment.no_proxy.split(",").length,
          })
          attempts.push(contender(runtime, proxy.environment))
        }
      }

      await setTimeout(attempt?.exited() ? 500 : 100)
    }

    if (!owner.current()) throw new Error("Enrollment withdrawn")
    signInLog(root, "service-timeout")
    throw new Error("Managed startup timed out")
  } finally {
    attempts.forEach((attempt) => attempt.release())
    retire.forEach((marker) => rmSync(marker, { force: true }))
    state.close()
    database.close()
  }
}

export function relay(service: Awaited<ReturnType<typeof attach>>, pid: () => number | undefined, renderer?: string) {
  return privateRelay(service, pid, { renderer, lite: !renderer })
}
