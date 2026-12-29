import { app, BaseWindow, BrowserWindow, dialog, ipcMain, session } from "electron"
import log from "electron-log/main.js"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, mkdirSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { desktopStartupBundle } from "@opencode/app/i18n/desktop-native"
import {
  closeLegacy,
  CredentialStoreError,
  enrollment,
  logoutEnrollment,
  recoverPending,
  replaceEnrollment,
  WithdrawalError,
  workspaceRoot,
} from "@opencode/thape/managed"
import { DesktopAuthError, desktopEmployee } from "@opencode/thape/sso"
import { Option, Schema } from "effect"
import { accountDesktop } from "../service/account-profile"
import { APP_ID } from "../constants"
import { environmentBearer } from "./environment-bearer"
import { marks } from "./marks"
import { signInLog, writeDiagnostic } from "./sign-in-log"
import {
  bindEmployee,
  finishUpgrade,
  legacyBearer,
  upgradeEligible,
  upgradeEmployee,
  verifyEntitlement,
} from "./upgrade"
import { transition, type State } from "./account-machine"
import { recoverableHeartbeat, watchHeartbeat } from "./heartbeat-machine"
import { windowBootstrapArgument, type WindowBootstrap } from "../../shared/window-bootstrap"
import {
  attach,
  authenticationMessage,
  checkPreviousService,
  logout,
  staged,
  verificationDetails,
} from "../service/managed"
import { getKeepServiceRunning, syncKeepRunning } from "../service/keep-running"
import { nativeT, setNativeTranslations } from "../native/translations"
import { registerRendererProtocol } from "../windows/protocol"

let account: State = { status: "open" }

let connection: Awaited<ReturnType<typeof attach>> | undefined

let heartbeat: ReturnType<typeof watchHeartbeat> | undefined

export function managedConnection() {
  if (account.status === "locked" || !connection?.current()) throw new Error("Managed desktop locked")

  return connection
}

// A launch can still be wiring the service, CLI or menu when the display pauses.
export async function waitForManagedConnection() {
  await heartbeat?.wait()

  return managedConnection()
}

// Only the host that claims retirement may report an outcome. Tear down every
// authenticated window immediately, even if a credential write is still draining.
function retire() {
  const previous = account
  account = transition(account, { type: "retire" })

  if (previous === account) return
  heartbeat?.stop()
  app.off("browser-window-created", pauseNewWindow)
  paused.clear()
  app.removeListener("before-quit", quitDuringLogin)
  BrowserWindow.getAllWindows().forEach((win) => win.destroy())

  return previous.status === "signing" ? previous.pending.catch(() => undefined) : Promise.resolve()
}

export function relayFailure(reason: string, withdraw?: () => Promise<void>, error?: Error) {
  if (!withdraw && heartbeat && recoverableHeartbeat(error)) return heartbeat.interrupt()
  lockManaged(reason, withdraw, error)
}

function lockManaged(reason: string, withdraw?: () => Promise<void>, error?: Error) {
  // Destroying the last window can run quit handlers before we reach the log.
  const lockedAt = new Date().toISOString()
  const pending = retire()

  if (!pending) return
  const details = { reason, lockedAt, ...verificationDetails(error) }
  void Promise.all([pending, withdraw?.().catch(recovery)]).then(([, result]) => {
    if (result) return accountWindow(result)

    try {
      // The last window is already gone. Windows can quit before an async dialog resolves.
      if (app.isPackaged && process.platform === "win32" && startupTimeout(details)) {
        if (dialog.showMessageBoxSync(startupDialog()) === 0) app.relaunch({ args: [] })
      }
    } finally {
      app.exit(78)
    }
  })

  // The process can exit before the normal async logging pipeline drains.
  const root = process.env.SIGMA_LITE_ROOT

  if (root) writeDiagnostic(root, "sign-in.log", { event: "desktop-locked", ...details })

  if (marks.logging) log.scope("main").error("managed desktop locked", details)
}

function startupTimeout(details: ReturnType<typeof verificationDetails> & { reason: string }) {
  // Limit the startup prompt to the first ten seconds of workspace restoration.
  if (!marks.window || Date.now() - marks.window >= 10_000) return false

  return (
    details.reason === "display-deadline" ||
    details.check === "relay-deadline" ||
    details.check === "verification-timeout" ||
    details.check === "heartbeat-late" ||
    (details.check === "grant-request" && details.code === "ABORT_ERR")
  )
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Only the typed withdrawal error distinguishes these recovery states.
function recovery(error: unknown) {
  return error instanceof WithdrawalError ? ("withdrawal" as const) : ("cleanup" as const)
}

function quitDuringLogin(event: Electron.Event) {
  if (account.status !== "signing") return
  event.preventDefault()
  void retire()?.then(() => app.exit(0))
}

export async function signOut(root: string) {
  const active = managedConnection()
  const pending = retire()

  try {
    logoutEnrollment(root, active.adapter, active.enrollmentID, app.isPackaged)
    await pending

    // A cancelled add can finish after the first delete and need compensation.
    if (readdirSync(root).some((name) => name.startsWith("cleanup-"))) throw new Error("Pending credential cleanup")
  } catch (error) {
    await pending
    accountWindow(recovery(error))
    throw new Error("MANAGED_SIGN_OUT_FAILED")
  }

  accountWindow("signed-out")
}

// Authentication must never use the workspace's persistent browser session.
const request = (url: string, init: RequestInit) =>
  session.fromPartition("managed-auth").fetch(url, { ...init, credentials: "omit" })

function startupDialog(error?: Error) {
  const buttons = [nativeT("desktop.auth.retry"), nativeT("desktop.recovery.action.quit")]

  if (error instanceof DesktopAuthError || error instanceof CredentialStoreError)
    buttons.push(nativeT("desktop.auth.signOut"))

  return {
    type: "warning",
    message: nativeT(authenticationMessage(error)),
    buttons,
    defaultId: 0,
    cancelId: 1,
  } satisfies Electron.MessageBoxOptions
}

// No renderer, stored project or account information is available before attachment.
export async function startupFailed(root: string, error?: Error) {
  signInLog(root, "startup-failed")
  console.error("Managed desktop locked. Check the service build and sign-in, then reopen.")

  if (app.isPackaged) {
    const choice = await dialog.showMessageBox(startupDialog(error))

    // Relaunch only on an explicit choice, without replaying launch links.
    if (choice.response === 0) app.relaunch({ args: [] })

    if (choice.response === 2) {
      try {
        logout(root, path.join(process.resourcesPath, "sigma-lite"))
      } catch {
        await dialog.showMessageBox({ type: "warning", message: nativeT("desktop.auth.cleanup") })
      }
    }
  }
}

// Run before registering the storage snapshot handler or restoring any window.
export async function prepareManaged(root: string, inherited?: string) {
  setNativeTranslations(desktopStartupBundle(app.getPreferredSystemLanguages()))
  const lite = app.isPackaged && process.argv.includes("--sigma-lite-enroll")
  const desktop = app.isPackaged ? path.dirname(root) : app.getPath("userData")

  if (!import.meta.env.OPENCODE_DESKTOP_EXTENSION) throw new Error("Missing desktop extension")

  if (app.isPackaged) {
    if (
      !import.meta.env.OPENCODE_SIGMA_MANAGED ||
      desktop !== accountDesktop(path.join(app.getPath("appData"), APP_ID)) ||
      app.getPath("userData") !== path.dirname(workspaceRoot(root))
    )
      throw new Error("Invalid managed desktop profile")

    // Managed service discovery precedes normal desktop initialization. Resolve the tab and service defaults once.
    const { default: extension } = await import("#desktop-main-extension")
    extension.environment?.({ resourcesPath: process.resourcesPath })
    delete process.env.OPENCODE_CONFIG_DIR

    if (process.platform !== "win32") mkdirSync(root, { recursive: true, mode: 0o700 })
  } else if (desktop !== path.join(root, "desktop") || existsSync(legacyBearer(desktop)))
    throw new Error("Use a dedicated development profile")
  app.on("before-quit", quitDuringLogin)

  const stage = app.isPackaged
    ? path.join(process.resourcesPath, "sigma-lite")
    : path.join(app.getAppPath(), "resources/sigma-lite")

  const build = staged(stage)

  if (app.isPackaged && (build.version !== app.getVersion() || !build.packaged))
    throw new Error("Invalid managed desktop package")

  let dismiss: (() => void) | undefined

  try {
    const adapter = build.adapter.path
    recoverPending(root, adapter)
    const current = enrollment(root, adapter)

    if (app.isPackaged && (current ? existsSync(legacyBearer(desktop)) : upgradeEligible(root))) {
      await checkPreviousService(root, homedir())
      const pending = upgradeEmployee(root, adapter, build.service.path, request, () => account.status === "signing")
      account = transition(account, { type: "begin", pending })
      await pending
        .finally(() => {
          account = transition(account, { type: "settled" })
        })
        .catch((error) => {
          if (error instanceof DesktopAuthError && (error.reason === "rejected" || error.reason === "denied"))
            closeLegacy(root)
          throw error
        })
    } else if (!current && !(await enrollFromEnvironment(root, adapter, inherited))) {
      if (lite) {
        app.exit(78)

        return false
      }

      const login = await signIn(root, adapter)

      if (!login) return false
      dismiss = login
    }
  } catch (error) {
    if (error instanceof CredentialStoreError && !app.isPackaged) {
      accountWindow("cleanup")

      return false
    }

    if (!(error instanceof WithdrawalError)) throw error
    accountWindow("withdrawal")

    return false
  }

  // The Lite supervisor attaches after this process releases the desktop lock.
  if (lite) {
    app.exit(0)

    return false
  }

  // The first verified login after reset can identify a returning employee.
  // Chromium has already opened the temporary profile, so select the saved
  // one before ready on a fresh launch, without replaying the sign-in dialog.
  if (app.isPackaged && app.getPath("userData") !== path.dirname(workspaceRoot(root))) {
    app.relaunch()
    app.exit(0)

    return false
  }

  // On Windows the updater's synchronous CommonJS loads can starve the first
  // heartbeat. Load the code before attachment and leave setup and errors to the plugin.
  if (app.isPackaged && process.platform === "win32" && existsSync(path.join(process.resourcesPath, "app-update.yml")))
    await import("electron-updater").catch(() => undefined)

  signInLog(root, "attach")
  const waiting = new AbortController()

  const timer = setTimeout(() => {
    if (!app.isPackaged || process.platform !== "win32") return
    void dialog
      .showMessageBox({
        message: nativeT("desktop.startup.connecting"),
        buttons: [nativeT("desktop.recovery.action.quit")],
        cancelId: 0,
        signal: waiting.signal,
      })
      .then(() => {
        if (!waiting.signal.aborted) app.exit(0)
      })
      .catch(() => {
        if (!waiting.signal.aborted) signInLog(root, "startup-dialog-failed")
      })
  }, 8000)

  try {
    connection = await attach(root, stage, request)
  } finally {
    clearTimeout(timer)
    waiting.abort()
  }

  signInLog(root, "attached")
  syncKeepRunning(root, getKeepServiceRunning())
  heartbeat = watchHeartbeat(connection, {
    pause(timing) {
      app.on("browser-window-created", pauseNewWindow)
      BaseWindow.getAllWindows().forEach(pauseWindow)
      writeDiagnostic(root, "sign-in.log", { event: "heartbeat-paused", ...timing })

      if (marks.logging) log.scope("main").warn("heartbeat-paused", timing)
    },
    resume() {
      app.off("browser-window-created", pauseNewWindow)
      paused.forEach((saved, win) => {
        if (win.isDestroyed()) return
        win.contentView.setVisible(saved.visible)

        if (saved.enabled) win.setEnabled(true)
      })
      paused.clear()
      signInLog(root, "heartbeat-resumed")

      if (marks.logging) log.scope("main").info("heartbeat-resumed")
    },
    lock: (reason, error) => lockManaged(reason, undefined, error),
  })
  await heartbeat.wait()

  if (account.status === "locked") return false

  return { dismiss }
}

// Keep the native windows and their renderers alive without displaying the workspace.
const paused = new Map<BaseWindow, { visible: boolean; enabled: boolean }>()

function pauseWindow(win: BaseWindow) {
  paused.set(win, { visible: win.contentView.getVisible(), enabled: win.isEnabled() })
  win.contentView.setVisible(false)
  win.setEnabled(false)
}

function pauseNewWindow(_event: Electron.Event, win: BrowserWindow) {
  pauseWindow(win)
}

async function enrollFromEnvironment(root: string, adapter: string, inherited?: string) {
  if (!app.isPackaged || existsSync(path.join(root, "owner"))) return false

  // Explicit sign-out seals unattended enrollment even before the first login.
  const eligible = () =>
    !existsSync(path.join(root, "legacy-closed")) &&
    !existsSync(legacyBearer(path.dirname(root))) &&
    !enrollment(root, adapter)

  if (!eligible()) return false

  const token = await environmentBearer(inherited)
  signInLog(root, token ? "environment-found" : "environment-missing")

  if (!token || !/^[!-~]{1,8192}$/.test(token)) return false

  return saveEnrollment(root, adapter, () => verifyEmployee(root, adapter, token), eligible)
    .then(() => true)
    .catch((error) => {
      if (error instanceof DesktopAuthError && error.reason === "rejected") return false
      throw error
    })
}

// The existing account dialog runs alone in a temporary partition. No desktop
// storage, plugin, renderer RPC port or legacy bearer-file writer is attached.
function accountWindow(accountResult?: WindowBootstrap["accountResult"]) {
  const win = new BrowserWindow({
    width: 540,
    height: 470,
    webPreferences: {
      partition: randomUUID(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(app.getAppPath(), "out/preload/index.cjs"),
      additionalArguments: [windowBootstrapArgument({ id: "enrollment", accountResult })],
    },
  })

  const url = "oc://renderer/index.html?enroll"
  const contents = win.webContents
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
  contents.on("will-navigate", (event) => event.preventDefault())
  registerRendererProtocol(path.join(app.getAppPath(), "out/renderer"), contents.session.protocol)

  if (accountResult) win.once("closed", () => app.exit(0))
  void win.loadURL(url)

  return { win, contents, url }
}

function signIn(root: string, adapter: string) {
  const { win, contents, url } = accountWindow()
  const login = Promise.withResolvers<(() => void) | undefined>()

  const cancel = () => {
    login.resolve(undefined)
    app.quit()
  }

  win.once("closed", cancel)
  win.once("closed", () => ipcMain.removeHandler("desktop-tabs-account"))

  ipcMain.handle("desktop-tabs-account", async (event, action, input) => {
    if (
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      contents.getURL() !== url ||
      action !== "sign-in"
    )
      throw new Error("Invalid account request")

    await enroll(root, adapter, input, () => !win.isDestroyed() && !enrollment(root, adapter))

    // Keep the form pending through attachment. The workspace takes over before the last window closes.
    login.resolve(() => {
      win.off("closed", cancel)
      win.destroy()
    })
    await once(win, "closed")
  })

  return login.promise
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Decode untrusted IPC input here.
export async function enroll(root: string, adapter: string, input: unknown, current: () => boolean) {
  const credentials = Schema.decodeUnknownOption(
    Schema.Struct({ username: Schema.NonEmptyString, password: Schema.NonEmptyString }),
  )(input)

  if (account.status !== "open" || Option.isNone(credentials)) throw new Error("MANAGED_SIGN_IN_FAILED")

  // Never return network errors, Keychain diagnostics or schema input to the dialog.
  return saveEnrollment(root, adapter, () => signInEmployee(root, adapter, credentials.value), current).catch(
    (error) => {
      const key = authenticationMessage(error instanceof Error ? error : undefined)
      throw new Error("MANAGED_SIGN_IN_FAILED " + key)
    },
  )
}

async function saveEnrollment(
  root: string,
  adapter: string,
  authenticate: () => Promise<string>,
  current: () => boolean,
) {
  signInLog(root, "begin")

  const pending = replaceEnrollment(
    root,
    adapter,
    authenticate,
    () => account.status === "signing" && current(),
    () => {
      signInLog(root, "publish")

      if (!connection) return
      // The old item can block on Keychain approval. Close authenticated
      // windows first and report only the settled replacement outcome.
      retire()
      void pending.then(
        () => accountWindow("signed-in"),
        (error) => accountWindow(recovery(error)),
      )
      connection.withdraw()
    },
  )

  account = transition(account, { type: "begin", pending })
  await pending
    .finally(() => {
      account = transition(account, { type: "settled" })
    })
    .then(() => {
      if (app.isPackaged) finishUpgrade(root)
      else signInLog(root, "enrolled")
    })
    .catch((error) => {
      signInLog(root, "failed")
      throw error
    })
}

async function signInEmployee(root: string, adapter: string, user: { username: string; password: string }) {
  signInLog(root, "sso")

  const response = await request("https://sso.thape.com.cn/users/sign_in", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: { Accept: "application/json", "Content-Type": "application/json", "JWT-AUD": "opencode" },
    body: JSON.stringify({ user: { ...user, username: user.username.trim() } }),
  }).catch(() => {
    throw new DesktopAuthError("unavailable")
  })

  signInLog(root, "sso", response.status)

  if (response.status === 401 || response.status === 422 || response.status === 403)
    throw new DesktopAuthError("invalid")

  if (!response.ok) throw new DesktopAuthError("unavailable")

  const data = Schema.decodeUnknownOption(Schema.Struct({ jwt_token: Schema.NonEmptyString }))(
    await response.json().catch(() => undefined),
  )

  if (Option.isNone(data)) throw new DesktopAuthError("invalid")

  return verifyEmployee(root, adapter, data.value.jwt_token.trim())
}

async function verifyEmployee(root: string, adapter: string, token: string) {
  signInLog(root, "employee")

  const employee = await desktopEmployee(token, async (url, init) => {
    const result = await request(url, init)
    signInLog(root, "employee", result.status)

    return result
  })

  signInLog(root, "profile")

  if (app.isPackaged) {
    const build = staged(path.join(process.resourcesPath, "sigma-lite"))

    if ((await verifyEntitlement(build.service.path, token)) !== employee.subject)
      throw new DesktopAuthError("mismatch")
  }

  await bindEmployee(root, adapter, employee.subject, request, app.isPackaged ? "interactive" : "development")

  return token
}
