import { EventEmitter } from "node:events"

// Observe the account URL and cancel before any credentials can be written.
const paths = { appData: process.cwd() }

process.resourcesPath = process.cwd()

export const app = Object.assign(new EventEmitter(), {
  isPackaged: true,
  getVersion: () => "0.0.0-dev-1",
  getPreferredSystemLanguages: () => ["en"],
  getAppPath: () => process.cwd(),
  getPath: (name) => paths[name],
  setPath: (name, value) => (paths[name] = value),
  setAboutPanelOptions() {},
  setName() {},
  setAppUserModelId() {},
  commandLine: { getSwitchValue: () => "", appendSwitch() {}, removeSwitch() {} },
  requestSingleInstanceLock() {
    console.log("lock")

    return true
  },
  whenReady: () => Promise.resolve(),
  relaunch: () => console.log("relaunch"),
  quit: () => app.emit("before-quit", { preventDefault() {} }),
  exit: (code) => process.exit(code),
})

export class BrowserWindow extends EventEmitter {
  static getAllWindows() {
    return []
  }
  webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, session: { protocol: {} } })
  async loadURL(url) {
    console.log(url)
    queueMicrotask(() => this.emit("closed"))
  }
}

export const ipcMain = {
  handle(channel) {
    console.log(channel)
  },
  removeHandler() {},
}

export const powerMonitor = {}

let attempts = 0

export const session = {
  fromPartition: () => ({
    async fetch(_url, init) {
      if (init.headers.Authorization !== "Bearer fixture") throw Error("Lost inherited key")
      const status = attempts++ === 0 ? 503 : 401
      console.log(status)

      return new Response(null, { status })
    },
  }),
}

export const dialog = {
  async showMessageBox() {
    console.log("retry")

    return { response: attempts === 1 ? 0 : 1 }
  },
}
