import { app, BrowserWindow } from "electron"
import { sameLoopbackServer } from "@opencode/app/loopback"
import { builtins } from "@opencode/gui-plugins/main"
import { runsOn, unavailableClient, type BridgeMenubarItem, type Entry, type Scope } from "@opencode/plugin/gui/host"
import {
  MenubarItem,
  type Plugin,
  type BaseContext,
  type App,
  type Caller,
  type Cleanup,
  type Cli,
  type Embeds,
  type Ipc,
  type IpcImpl,
  type IpcProvider,
  type IpcSpec,
  type Log,
  type MainContext,
  type OS,
  type Params,
  type Registry,
  type ServerEndpoint,
  type ServerEndpoints,
  type Windows,
} from "@opencode/plugin/gui/main"
import type { BuiltinCatalog, BuiltinMainContext, Lifecycle } from "@opencode/plugin/gui/builtin"
import { Exit, Match, Predicate, Schema } from "effect"
import type { PluginEndpoint, PluginInstalled } from "../../shared/ipc-rpc/plugins"
import {
  PluginAvailable,
  PluginEvent,
  PluginMenubarItemsChanged,
  PluginState,
  PluginsChanged,
  type DesktopEvent,
} from "../../shared/ipc-rpc/events"
import { CHANNEL, VERSION } from "../constants"
import { emitIpcEvent } from "../ipc-events"
import { isQuitting, type Handoff, type State } from "../lifecycle/machine"
import { refreshMenu, setMenubarProvider, windowsLiteMenuItem } from "../native/menu"
import {
  formatNativeTemplate,
  nativeLocale,
  nativeMessage,
  nativePluralCategory,
  onNativeTranslations,
} from "../native/translations"
import { SidecarCredentials } from "../service/sidecar-credentials"
import type { Database } from "../storage/database"
import type { StateStore } from "../storage/state"
import {
  getLastFocusedWindow,
  getMainWindows,
  getPrimaryWebContents,
  getRendererWindows,
  onMainWindow,
  onRendererWindow,
} from "../windows"
import { PluginError } from "./error"
import { createLifecycle, type ErrorLog, type Instance, type Revision } from "./lifecycle"
import { createManager } from "./manager"
import {
  createHostState,
  selectCatalogMessages,
  transitionHost,
  type HostCommand,
  type HostEvent,
} from "./host-machine"
import { getStore } from "../storage/store"
import { createStorage } from "./storage"
import { createEmbeds } from "./embeds"

export type PluginHost = ReturnType<typeof createHost>

type Loaded = {
  readonly setup: Plugin.MainSetup
  readonly i18n?: BuiltinCatalog
}

/** An Ipc method with its spec erased: Ipcs of every spec share one table, and `call` runs the spec's codecs. */
type Method = IpcImpl<IpcSpec>[string]

/** A value one of an Ipc's schemas governs, erased like the methods that take it. */
type Value = Parameters<Method>[0]

type Provider = {
  readonly plugin: string
  readonly signal: AbortSignal
  readonly spec: IpcSpec
  readonly methods: ReadonlyMap<string, Method>
  readonly state?: (window: number) => Value
}

/** The APIs a main context exposes as properties, as each instance creates them on first read. */
type HostApis = {
  -readonly [K in Exclude<
    keyof BuiltinMainContext,
    keyof BaseContext | "onCleanup" | "provide"
  >]?: BuiltinMainContext[K]
}

/** A contribution as `add` stores it, with its registry's item type erased; `list` restores it. */
type Item = Parameters<MainContext["add"]>[1]

type Contribution = { readonly registry: string; readonly plugin: string; readonly value: Item }

const os = Match.value(process.platform).pipe(
  Match.when("darwin", () => "macos" as const),
  Match.when("win32", () => "windows" as const),
  Match.orElse(() => "linux" as const),
) satisfies OS

/**
 * The main-process GUI plugin host. Every main plugin is an app-scoped singleton; windows
 * reach its Ipcs over the bridge and main scopes state and events by `caller.window`.
 */
export function createHost(input: {
  /** Distribution plugins, composed with the built-ins before activation and ID reservation. */
  readonly entries?: readonly Entry[]
  readonly db: Database
  readonly state: StateStore
  readonly cli: Cli
  /** Windows per Ipc that asked for state; shared with the IPC layer, which records them first. */
  readonly subscriptions: Map<string, Set<number>>
  /** The server endpoints each window last pushed. */
  readonly servers: Map<number, readonly PluginEndpoint[]>
  /** Where the app stands between running and exiting; plugins start only while it is not quitting. */
  readonly appState: () => State
  /** Stops every plugin but the one whose scope is `keep`, then runs the handoff or relaunches. */
  readonly restart: (keep: Scope, handoff?: Handoff) => Promise<void>
  readonly log: ErrorLog
  /** Plugin logs at their own level. */
  readonly write: <Data extends Readonly<Record<string, unknown>>>(
    level: "debug" | "info" | "warn" | "error",
    message: string,
    data: Data,
  ) => void
}) {
  const definitions: readonly Entry[] = [...builtins, ...(input.entries ?? [])]
  const ids = new Set<string>()

  definitions.forEach((definition) => {
    if (ids.has(definition.id)) throw new Error(`Duplicate bundled plugin ID: ${definition.id}`)

    ids.add(definition.id)
  })

  const local = definitions.filter((definition) => runsOn(definition, os))

  const manager = createManager(
    input.db,
    definitions.map((definition) => definition.id),
  )

  const embeds = createEmbeds()
  const entries = new Map<string, Contribution>()
  const ipcs = new Map<string, Provider>()
  const closed = new Set<(win: BrowserWindow) => void>()
  let nextEntry = 0

  const broadcast = (event: DesktopEvent) =>
    getRendererWindows().forEach((win) => emitIpcEvent(getPrimaryWebContents(win), event))

  const changed = () => broadcast(new PluginsChanged({ list: installed() }))

  const subscribers = (ipc: string, window?: number) => {
    const ids = input.subscriptions.get(ipc)

    if (!ids) return []

    return [...ids]
      .filter((id) => window === undefined || id === window)
      .flatMap((id) => {
        const win = BrowserWindow.fromId(id)

        if (win && !win.isDestroyed()) return [win]
        ids.delete(id)

        return []
      })
  }

  const pushState = (ipc: string, provider: Provider, window?: number) => {
    const schema = provider.spec.state
    const stateOf = provider.state

    if (!schema || !stateOf) return
    subscribers(ipc, window).forEach((win) => {
      const encoded = Schema.encodeUnknownExit(schema)(stateOf(win.id))

      if (Exit.isFailure(encoded))
        return input.log("plugin state encoding failed", { ipc, cause: String(encoded.cause) })
      emitIpcEvent(getPrimaryWebContents(win), new PluginState({ ipc, state: encoded.value }))
    })
  }

  const menubarItems = () => {
    const items = [...entries.values()].flatMap((entry) => {
      if (entry.registry !== MenubarItem.id) return []
      const item = read(entry)

      return isMenubarItem(item) ? [{ id: `${entry.plugin}.${item.id}`, plugin: entry.plugin, item }] : []
    })

    const lite = windowsLiteMenuItem()

    if (lite) items.unshift({ id: lite.id, plugin: "sigma", item: lite })
    const published = new Set(items.map((item) => item.id))

    // `after` names a sibling from the same plugin by its local id, or a built-in item.
    return items.map((entry) => {
      const after = entry.item.after
      const sibling = `${entry.plugin}.${after}`

      return { ...entry, after: after === undefined ? undefined : published.has(sibling) ? sibling : after }
    })
  }

  const scheduleMenubar = () => dispatch({ type: "menubar.scheduled" })

  const listMenubarItems = (): BridgeMenubarItem[] =>
    menubarItems().map((entry) => {
      const item = {
        menu: entry.item.menu,
        id: entry.id,
        label: entry.item.label,
        enabled: entry.item.enabled?.() ?? true,
      }

      // The IPC schema takes `after` as an optional key: it is left out rather than undefined.
      return entry.after === undefined ? item : { ...item, after: entry.after }
    })

  const server = (id: string): ServerEndpoint | undefined => {
    const sidecar = SidecarCredentials.get()

    // The app's own server is known here first-hand; the renderer never holds its credential.
    if (id === "sidecar") {
      if (!sidecar) return undefined
      const authorization = SidecarCredentials.authorization(sidecar, sidecar.url)

      return { id, url: sidecar.url, headers: authorization ? { authorization } : {}, sameMachine: true }
    }

    const endpoint = [...input.servers]
      .reverse()
      .flatMap(([window, list]) => {
        if (BrowserWindow.fromId(window)) return list
        input.servers.delete(window)

        return []
      })
      .find((item) => item.id === id)

    if (!endpoint) return undefined

    const authorization = endpoint.password
      ? `Basic ${Buffer.from(`opencode:${endpoint.password}`).toString("base64")}`
      : SidecarCredentials.authorization(sidecar, endpoint.url)

    return {
      id,
      url: endpoint.url,
      headers: authorization ? { authorization } : {},
      // The window's rule for a local server, so the pane offers extensions exactly where pages share the profile.
      sameMachine: sameLoopbackServer(endpoint.url, sidecar?.url),
      password: endpoint.password,
    }
  }

  const about = {
    name: "opencode",
    version: VERSION,
    channel: CHANNEL,
    platform: "desktop",
    packaged: app.isPackaged,
  } satisfies App

  const serverEndpoints = { get: server } satisfies ServerEndpoints

  const desktopLog = {
    write: (level, message, data) => input.write(level, message, data ?? {}),
  } satisfies Log

  const lifecycle = createLifecycle({
    loader: (id) => loader(id),
    enabled: (id) => manager.enabled(id),
    changed: () => changed(),
    state: input.appState,
    restart: input.restart,
    log: input.log,
  })

  const loader = (id: string): (() => Promise<Revision>) | undefined => {
    const builtin = local.find((definition) => definition.id === id)
    const main = builtin?.mainEntry

    if (!main) return undefined

    return () =>
      main().then((module) =>
        // SAFETY: a bundled main entry exports a Plugin.MainSetup and receives the host's context.
        prepare(id, { setup: module.default as Plugin.MainSetup, i18n: builtin.i18n }),
      )
  }

  let state = createHostState<Instance>(nativeLocale())
  const catalogTimers = new Map<Instance, ReturnType<typeof setTimeout>>()
  const quitting = () => isQuitting(input.appState())

  const dispatch = (event: HostEvent<Instance>) => {
    const next = transitionHost(state, event)
    state = next.state
    // Each command runs on its own, so one that throws cannot keep the rest from running.
    next.commands.forEach((command) =>
      Promise.try(() => perform(command)).catch((cause: unknown) =>
        input.log("plugin host command failed", { command: command.type, cause: String(cause) }),
      ),
    )
  }

  const perform = (command: HostCommand<Instance>) => {
    switch (command.type) {
      case "queue-menubar":
        return queueMicrotask(() => dispatch({ type: "menubar.flushed", quitting: quitting() }))
      case "publish-menubar":
        refreshMenu()

        return broadcast(new PluginMenubarItemsChanged({ items: listMenubarItems() }))
      case "load-catalog": {
        const owner = command.owner
        const attempt = command.attempt
        clearTimeout(catalogTimers.get(owner))
        catalogTimers.set(
          owner,
          setTimeout(() => dispatch({ type: "catalog.timed-out", owner, attempt }), command.timeoutMs),
        )

        return void Promise.try(command.load).then(
          (module) => dispatch({ type: "catalog.loaded", owner, attempt, messages: module.default }),
          () => dispatch({ type: "catalog.failed", owner, attempt }),
        )
      }

      case "cancel-catalog-timer":
        clearTimeout(catalogTimers.get(command.owner))
        catalogTimers.delete(command.owner)

        return
      case "resolve-catalog-ready":
        return command.replies.forEach((reply) => reply())
    }
  }

  /** A loaded revision of the plugin's main code; each instance of it gets its own setup context. */
  const prepare =
    (id: string, loaded: Loaded): Revision =>
    (instance) =>
      createContext(id, loaded, instance)

  const createContext = (id: string, loaded: Loaded, instance: Instance): ReturnType<Revision> => {
    const signal = instance.scope.signal
    const contribute = instance.contribute
    // Registered first, so it runs last: the instance's embeds go after everything else it contributed. They are
    // owned by the instance, so releasing them never touches a replacement's.
    contribute(() => embeds.releaseOwner(instance))

    // Setup waits for the instance's copy in the app locale; the host keeps it in that locale until the instance goes.
    const ready = new Promise<void>((reply) =>
      dispatch({ type: "catalog.registered", owner: instance, catalog: loaded.i18n, reply }),
    )

    contribute(() => dispatch({ type: "catalog.unregistered", owner: instance }))
    // The instance's HostApis, each created on first read.
    const created: HostApis = {}

    function add<T>(registry: Registry<T>, item: T | (() => T | undefined)): Cleanup {
      if (signal.aborted) return () => {}

      const key = `${id}/${++nextEntry}`
      entries.set(key, { registry: registry.id, plugin: id, value: item })

      if (registry.id === MenubarItem.id) scheduleMenubar()

      return contribute(() => {
        if (entries.delete(key) && registry.id === MenubarItem.id) scheduleMenubar()
      })
    }

    function list<T>(registry: Registry<T>): readonly T[] {
      return [...entries.values()].flatMap((entry) => {
        if (entry.registry !== registry.id) return []
        const value = read(entry)

        // SAFETY: only `add` stores entries, under the id of the typed registry it was given, so this registry's items
        // are T.
        return value === undefined ? [] : [value as T]
      })
    }

    function provide<S extends IpcSpec>(token: Ipc<S>, impl: IpcImpl<S>): IpcProvider<S>
    function provide(token: Ipc, impl: IpcImpl<IpcSpec>): IpcProvider<IpcSpec> {
      // Only IPC tokens have a schema the main process can serve.
      if (token.kind !== "ipc") throw new Error("Contracts are provided by a plugin's renderer entry")

      const ipc = token.id

      // A plugin provides only under its own id, so windows find the provider from the Ipc's id.
      if (ipc !== id && !ipc.startsWith(`${id}.`)) throw new Error(`${id} provides only its own Ipcs, not "${ipc}"`)

      const current = ipcs.get(ipc)

      if (current && current.plugin !== id) throw new Error(`Ipc "${ipc}" is already provided by ${current.plugin}`)

      const methods = new Map(
        Object.keys(token.spec.methods).map((name) => {
          const method = Predicate.hasProperty(impl, name) ? impl[name] : undefined

          if (!isMethod(method)) throw new Error(`Ipc "${ipc}" is missing method "${name}"`)

          return [name, (value: Value, caller: Caller) => method.call(impl, value, caller)] as const
        }),
      )

      const stateOf = Predicate.hasProperty(impl, "state") ? impl.state : undefined

      const provider: Provider = {
        plugin: id,
        signal,
        spec: token.spec,
        methods,
        state: isState(stateOf) ? (window) => stateOf.call(impl, window) : undefined,
      }

      const live = () => ipcs.get(ipc) === provider

      const dispose = signal.aborted
        ? () => {}
        : contribute(() => {
            if (!live()) return
            ipcs.delete(ipc)
            broadcast(new PluginAvailable({ ipc, available: false }))
          })

      if (!signal.aborted) {
        ipcs.set(ipc, provider)
        broadcast(new PluginAvailable({ ipc, available: true }))
        pushState(ipc, provider)
      }

      return {
        changed(window) {
          if (live()) pushState(ipc, provider, window)
        },
        emit(name, data, window) {
          if (!live()) return
          const schema = token.spec.events?.[name]

          if (!schema) throw new Error(`Ipc "${ipc}" has no event "${name}"`)
          const encoded = Schema.encodeUnknownExit(schema)(data)

          if (Exit.isFailure(encoded))
            return input.log("plugin event encoding failed", { ipc, name, cause: String(encoded.cause) })
          const event = new PluginEvent({ ipc, name, data: encoded.value })

          if (window === undefined) return broadcast(event)
          const win = BrowserWindow.fromId(window)

          if (win && !win.isDestroyed()) emitIpcEvent(getPrimaryWebContents(win), event)
        },
        dispose,
      }
    }

    const storage = () => (created.storage ??= createStorage(input.state, getStore, id, true))

    // Every plugin's context has the members only built-ins use, which `builtinMainContext` reads.
    const context: BuiltinMainContext = {
      managedRemote:
        process.env.SIGMA_LITE_ROOT !== undefined
          ? async (method) => {
              const { managedConnection } = await import("../lifecycle/employee")

              return managedConnection().remote(method)
            }
          : undefined,
      id,
      options: {},
      get client() {
        return unavailableClient()
      },
      signal,
      onCleanup: (fn) => void instance.scope.addFinalizer(fn),
      get storage() {
        return storage()
      },
      get log() {
        return desktopLog
      },
      get lifecycle() {
        return (created.lifecycle ??= {
          restart: (handoff) => lifecycle.restart(instance.scope, handoff),
        } satisfies Lifecycle)
      },
      get app() {
        return about
      },
      get serverEndpoints() {
        return serverEndpoints
      },
      get windows() {
        return (created.windows ??= {
          get: (window) => getMainWindows().find((win) => win.id === window),
          list: getMainWindows,
          contents: getPrimaryWebContents,
          focused: () => getLastFocusedWindow() ?? undefined,
          on: (event, handler) => {
            if (event === "open") return contribute(onMainWindow(handler))
            closed.add(handler)

            return contribute(() => {
              closed.delete(handler)
            })
          },
        } satisfies Windows)
      },
      get embeds() {
        return (created.embeds ??= {
          create: (view, win) => {
            const embed = embeds.create(instance, view, win)

            // Created by a setup that outlived its instance: taken down at once, like any late contribution.
            if (signal.aborted) contribute(embed.dispose)

            return embed
          },
        } satisfies Embeds)
      },
      get cli() {
        return input.cli
      },
      add,
      list,
      provide,
      t: (key: string, params?: Params) =>
        formatNativeTemplate(selectCatalogMessages(state, instance)[key] ?? nativeMessage(key) ?? key, params),
      plural: (key: string, count: number, params?: Params) => {
        const category = nativePluralCategory(count)
        const messages = selectCatalogMessages(state, instance)

        const template =
          messages[`${key}.${category}`] ??
          messages[`${key}.other`] ??
          nativeMessage(`${key}.${category}`) ??
          nativeMessage(`${key}.other`) ??
          key

        return formatNativeTemplate(template, { ...params, count })
      },
    }

    return {
      ready,
      // A returned cleanup is a finalizer, as a server or TUI plugin's returned cleanup runs when it stops.
      setup: () =>
        Promise.resolve(loaded.setup(context)).then((cleanup) => {
          if (Predicate.isFunction(cleanup)) instance.scope.addFinalizer(cleanup)
        }),
    }
  }

  const known = (id: string) => local.some((definition) => definition.id === id)

  const installed = (): PluginInstalled[] =>
    local.map((definition) => ({
      id: definition.id,
      builtin: true,
      enabled: manager.enabled(definition.id),
      ...failure(lifecycle.failure(definition.id)),
    }))

  const wire = (win: BrowserWindow, main: boolean) => {
    const window = win.id
    const forget = () => input.subscriptions.forEach((ids) => ids.delete(window))
    getPrimaryWebContents(win).on(
      "did-start-navigation",
      (event: Electron.Event<{ isMainFrame: boolean; isSameDocument: boolean }>) => {
        if (!event.isMainFrame || event.isSameDocument) return
        // The renderer is reloading: it lays embeds out and subscribes again once it is back.
        embeds.reset(window)
        forget()
      },
    )
    win.once("closed", () => {
      embeds.releaseWindow(window)
      forget()
      input.servers.delete(window)

      if (main) closed.forEach((listener) => listener(win))
    })
  }

  // The host lives as long as the app, so it never stops following windows and the locale.
  const mainWindows = new Set(getMainWindows())
  getRendererWindows().forEach((win) => wire(win, mainWindows.has(win)))
  onRendererWindow((win, id) => wire(win, id !== "settings"))

  onNativeTranslations(() => dispatch({ type: "locale.changed", locale: nativeLocale() }))

  setMenubarProvider(() =>
    menubarItems().map((entry) => ({
      menu: entry.item.menu,
      id: entry.id,
      label: entry.item.label,
      after: entry.after,
      enabled: () => entry.item.enabled?.() ?? true,
      run: () => entry.item.run(getLastFocusedWindow() ?? undefined),
    })),
  )

  const activateAll = async () => {
    await Promise.all(local.map((definition) => lifecycle.activate(definition.id)))
  }

  return {
    start: activateAll,
    /** Refresh the menu and reactivate plugins after a failed restart handoff. */
    async resume() {
      scheduleMenubar()
      await activateAll()
    },
    async stop() {
      await lifecycle.stop()
    },
    /** Activates the plugin whose id the Ipc's id names, ahead of `start`. */
    demand(ipc: string) {
      if (ipcs.has(ipc)) return

      const entry = local.find((definition) => ipc === definition.id || ipc.startsWith(`${definition.id}.`))

      if (entry) void lifecycle.activate(entry.id)
    },
    snapshot(ipc: string, window: number) {
      const provider = ipcs.get(ipc)

      if (!provider) return { available: false }
      const schema = provider.spec.state
      const stateOf = provider.state

      if (!schema || !stateOf) return { available: true }
      const encoded = Schema.encodeUnknownExit(schema)(stateOf(window))

      if (Exit.isSuccess(encoded)) return { available: true, state: encoded.value }
      input.log("plugin state encoding failed", { ipc, cause: String(encoded.cause) })

      return { available: true }
    },
    async call(request: { readonly ipc: string; readonly method: string; readonly input?: unknown }, caller: Caller) {
      const provider = ipcs.get(request.ipc)

      if (!provider) throw new PluginError("unavailable")
      const method = provider.methods.get(request.method)
      const spec = method ? provider.spec.methods[request.method] : undefined

      if (!method || !spec) throw new PluginError("method")

      const value = spec.input
        ? await Schema.decodeUnknownPromise(spec.input)(request.input).catch((cause: unknown) => {
            throw new PluginError("input", { cause, message: String(cause) })
          })
        : undefined

      // Withdrawn while the input decoded: the disposed instance is not called.
      if (ipcs.get(request.ipc) !== provider) throw new PluginError("unavailable")

      const output = await method(value, {
        window: caller.window,
        signal: AbortSignal.any([caller.signal, provider.signal]),
      })

      if (!spec.output) return undefined

      return Schema.encodeUnknownPromise(spec.output)(output).catch((cause: unknown) => {
        throw new PluginError("output", { cause, message: String(cause) })
      })
    },
    embed: embeds.layout,
    capture: (window: number, id: string) =>
      embeds.capture(window, id).then((image) => (image ? new Uint8Array(image.toJPEG(90)) : undefined)),
    listMenubarItems,
    runMenubarItem(window: number, id: string) {
      const entry = menubarItems().find((item) => item.id === id)

      if (!entry || !(entry.item.enabled?.() ?? true)) return
      entry.item.run(BrowserWindow.fromId(window) ?? undefined)
    },
    list: installed,
    async enable(id: string) {
      if (!known(id)) throw new PluginError("notFound")

      manager.setEnabled(id, true)
      changed()
      await lifecycle.activate(id)
    },
    async disable(id: string) {
      if (!known(id)) throw new PluginError("notFound")

      manager.setEnabled(id, false)
      // Windows stop the plugin now; main's teardown may take until its deadline.
      changed()
      await lifecycle.deactivate(id)
      // A plugin that is off shows no error from its last run.
      lifecycle.forget(id)
      changed()
    },
    /** A failed reload keeps the last good revision running. */
    async reload(id: string) {
      if (!known(id)) throw new PluginError("notFound")
      await lifecycle.reload(id)
      changed()
    },
  }
}

function read(entry: Contribution) {
  return isGetter(entry.value) ? entry.value() : entry.value
}

function isGetter(value: Item): value is () => Item {
  return Predicate.isFunction(value)
}

function isMethod(value: unknown): value is Method {
  return Predicate.isFunction(value)
}

function isState(value: unknown): value is (window: number) => Value {
  return Predicate.isFunction(value)
}

function isMenubarItem(value: Item): value is MenubarItem {
  return (
    Predicate.hasProperty(value, "id") &&
    Predicate.hasProperty(value, "menu") &&
    Predicate.hasProperty(value, "label") &&
    Predicate.hasProperty(value, "run") &&
    Predicate.isString(value.id) &&
    Predicate.isString(value.label) &&
    Predicate.isFunction(value.run)
  )
}

function failure(value: string | undefined) {
  return value === undefined ? {} : { error: value }
}
