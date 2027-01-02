import { app, BrowserWindow, dialog, ipcMain, powerMonitor, session } from "electron"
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
import { APP_ID, liteEnrollment } from "../constants"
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
import { enrollmentExit, startupAction, transition, type State } from "./account-machine"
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

const lite = liteEnrollment(process.argv)

let account: State = { status: "open" }

let connection: Awaited<ReturnType<typeof attach>> | undefined

export function managedConnection() {
  if (account.status === "locked" || !connection?.current()) throw new Error("Managed desktop locked")

  return connection
}

export async function waitForManagedConnection() {
  if (!(await connection?.ensure())) throw new Error("Managed desktop unavailable")

  return managedConnection()
}

// Only the host that claims retirement may report an outcome. Tear down every
// authenticated window immediately, even if a credential write is still draining.
function retire() {
  const previous = account
  account = transition(account, { type: "retire" })

  if (previous === account) return
  connection?.close()

  if (!lite) app.removeListener("before-quit", quitDuringLogin)
  BrowserWindow.getAllWindows().forEach((win) => win.destroy())

  return previous.status === "signing" ? previous.pending.catch(() => undefined) : Promise.resolve()
}

function lockManaged(reason: string, withdraw?: () => Promise<void>, error?: Error) {
  // Destroying the last window can run quit handlers before we reach the log.
  const lockedAt = new Date().toISOString()
  const pending = retire()

  if (!pending) return
  const details = { reason, lockedAt, ...verificationDetails(error) }
  void Promise.all([pending, withdraw?.().catch(recovery)]).then(([, result]) => {
    if (result) return accountWindow(result)

    app.exit(78)
  })

  // The process can exit before the normal async logging pipeline drains.
  const root = process.env.SIGMA_LITE_ROOT

  if (root) writeDiagnostic(root, "sign-in.log", { event: "desktop-locked", ...details })

  if (marks.logging) log.scope("main").error("managed desktop locked", details)
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Only the typed withdrawal error distinguishes these recovery states.
function recovery(error: unknown) {
  return error instanceof WithdrawalError ? ("withdrawal" as const) : ("cleanup" as const)
}

function quitDuringLogin(event: Electron.Event) {
  if (!lite && account.status !== "signing") return
  event.preventDefault()
  void retire()?.then(() => app.exit(lite ? enrollmentExit.cancelled : 0))
}

export async function signOut(root: string) {
  // Withdrawal targets this enrollment even while transport is recovering.
  if (account.status === "locked" || !connection) throw new Error("Managed desktop locked")
  const active = connection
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
async function startupFailed(root: string, error?: Error) {
  signInLog(root, "startup-failed")
  console.error("Managed desktop locked. Check the service build and sign-in, then reopen.")

  if (app.isPackaged) {
    const choice = await dialog.showMessageBox(startupDialog(error))

    const action = startupAction(choice.response, lite)

    if (action === "retry") return true

    if (action === "relaunch") app.relaunch({ args: [] })

    if (action === "logout") {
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
  app.on("before-quit", quitDuringLogin)

  // Only the sign-in outcome may end the helper, including while a
  // cancelled credential write drains after the last window closes.
  if (lite) app.on("window-all-closed", () => {})

  // Retry stays in this process under the same lock. The caller still
  // waits for the original process and no launch arguments are replayed.
  for (;;) {
    try {
      return await startManaged(root, inherited)
    } catch (error) {
      if (account.status === "locked") return false

      if (await startupFailed(root, error instanceof Error ? error : undefined).catch(() => false)) continue
      app.exit(enrollmentExit.failed)

      return false
    }
  }
}

async function startManaged(root: string, inherited?: string) {
  const desktop = app.isPackaged ? path.dirname(root) : app.getPath("userData")

  if (!import.meta.env.OPENCODE_DESKTOP_EXTENSION) throw new Error("Missing desktop extension")

  if (app.isPackaged) {
    if (
      !import.meta.env.OPENCODE_SIGMA_MANAGED ||
      desktop !== accountDesktop(path.join(app.getPath("appData"), APP_ID)) ||
      app.getPath("userData") !== path.dirname(workspaceRoot(root))
    )
      throw new Error("Invalid managed desktop profile")

    // Only Full discovers a service here. Lite's launcher resolves its own
    // defaults after the account host exits.
    if (!lite) {
      const { default: extension } = await import("#desktop-main-extension")
      extension.environment?.({ resourcesPath: process.resourcesPath })
    }

    delete process.env.OPENCODE_CONFIG_DIR

    if (process.platform !== "win32") mkdirSync(root, { recursive: true, mode: 0o700 })
  } else if (desktop !== path.join(root, "desktop") || existsSync(legacyBearer(desktop)))
    throw new Error("Use a dedicated development profile")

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

    const upgrade = app.isPackaged && (current ? existsSync(legacyBearer(desktop)) : upgradeEligible(root))

    const automatic = upgrade
      ? await migrateEmployee(root, adapter, build.service.path, !!current)
      : !!current || (await enrollFromEnvironment(root, adapter, inherited))

    if (!automatic) {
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

  // The waiting caller resolves the active profile again after we exit.
  if (lite) {
    dismiss?.()
    app.exit(enrollmentExit.ready)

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
    const active = await attach(root, stage, request)
    connection = active
    await active.start(root, lockManaged).catch((error) => {
      active.close()
      throw error
    })
    powerMonitor.on("resume", () => void active.recover())
    app.once("will-quit", active.close)
  } finally {
    clearTimeout(timer)
    waiting.abort()
  }

  signInLog(root, "attached")
  syncKeepRunning(root, getKeepServiceRunning())

  if (account.status === "locked") return false

  return { dismiss }
}

async function migrateEmployee(root: string, adapter: string, service: string, enrolled: boolean) {
  await checkPreviousService(root, homedir())
  const pending = upgradeEmployee(root, adapter, service, request, () => account.status === "signing")
  account = transition(account, { type: "begin", pending })

  return pending
    .finally(() => {
      account = transition(account, { type: "settled" })
    })
    .then(() => true)
    .catch((error) => {
      if (error instanceof DesktopAuthError && (error.reason === "rejected" || error.reason === "denied"))
        closeLegacy(root)

      if (lite && !enrolled && error instanceof DesktopAuthError && error.reason === "rejected") return false
      throw error
    })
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

  return saveEnrollment(root, adapter, (assertPending) => verifyEmployee(root, adapter, token, assertPending), eligible)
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

  if (accountResult) win.once("closed", () => app.exit(lite ? enrollmentExit.failed : 0))

  // The shortcut waits for us even if the form never becomes usable.
  const failed = () => {
    if (win.isDestroyed()) return

    if (accountResult) return win.destroy()
    void retire()?.then(() => app.exit(enrollmentExit.failed))
  }

  if (lite) {
    contents.once("did-navigate", (_event, _url, status) => {
      if (status >= 400) failed()
    })
    contents.once("render-process-gone", failed)
    contents.once("preload-error", failed)
    void win.loadURL(url).catch(failed)
  } else void win.loadURL(url)

  return { win, contents, url }
}

function signIn(root: string, adapter: string) {
  const { win, contents, url } = accountWindow()
  const login = Promise.withResolvers<(() => void) | undefined>()

  const cancel = () => {
    login.resolve(undefined)

    if (account.status !== "locked") app.quit()
  }

  win.once("closed", () => ipcMain.removeHandler("desktop-tabs-account"))
  win.once("closed", cancel)

  ipcMain.handle("desktop-tabs-account", async (event, action, input) => {
    if (
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      contents.getURL() !== url ||
      action !== "sign-in"
    )
      throw new Error("Invalid account request")

    await enroll(root, adapter, input, () => !win.isDestroyed() && !enrollment(root, adapter))

    // Full keeps the form pending through attachment. Lite dismisses it immediately after publication.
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
  return saveEnrollment(
    root,
    adapter,
    (assertPending) => signInEmployee(root, adapter, credentials.value, assertPending),
    current,
  ).catch((error) => {
    const key = authenticationMessage(error instanceof Error ? error : undefined)
    throw new Error("MANAGED_SIGN_IN_FAILED " + key)
  })
}

async function saveEnrollment(
  root: string,
  adapter: string,
  authenticate: (assertPending: () => void) => Promise<string>,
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

async function signInEmployee(
  root: string,
  adapter: string,
  user: { username: string; password: string },
  assertPending: () => void,
) {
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

  return verifyEmployee(root, adapter, data.value.jwt_token.trim(), assertPending)
}

async function verifyEmployee(root: string, adapter: string, token: string, assertPending: () => void) {
  signInLog(root, "employee")

  const employee = await desktopEmployee(token, async (url, init) => {
    const result = await request(url, init)
    signInLog(root, "employee", result.status)

    return result
  })

  assertPending()
  signInLog(root, "profile")

  if (app.isPackaged) {
    const build = staged(path.join(process.resourcesPath, "sigma-lite"))

    if ((await verifyEntitlement(build.service.path, token)) !== employee.subject)
      throw new DesktopAuthError("mismatch")
  }

  await bindEmployee(
    root,
    adapter,
    employee.subject,
    request,
    app.isPackaged ? "interactive" : "development",
    assertPending,
  )

  return token
}
