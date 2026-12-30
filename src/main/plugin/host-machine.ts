import type { BuiltinCatalog } from "@opencode/plugin/gui/builtin"
import type { Messages } from "@opencode/plugin/gui/main"
import { Predicate } from "effect"

/** How long a locale's catalog may load before the plugin falls back to English. */
export const CATALOG_TIMEOUT_MS = 5_000

export type HostCatalogLoader = () => Promise<{ readonly default: Messages }>

// A plugin instance's copy in the app locale. While a locale loads the instance keeps the copy it had; `ready` is the
// instance's setup waiting for its first copy, and is undefined once the instance runs.
export type HostCatalog =
  | {
      readonly status: "loading"
      readonly catalog: BuiltinCatalog | undefined
      readonly messages: Messages
      readonly attempt: number
      readonly ready: (() => void) | undefined
    }
  | { readonly status: "ready"; readonly catalog: BuiltinCatalog | undefined; readonly messages: Messages }

export type HostState<Owner = unknown> = {
  readonly nextAttempt: number
  readonly menubarQueued: boolean
  readonly locale: string
  readonly catalogs: ReadonlyMap<Owner, HostCatalog>
}

export type HostEvent<Owner = unknown> =
  | { readonly type: "menubar.scheduled" }
  | { readonly type: "menubar.flushed"; readonly quitting: boolean }
  | { readonly type: "locale.changed"; readonly locale: string }
  /** A plugin instance was created; `reply` lets its setup run once its copy is in the app locale. */
  | {
      readonly type: "catalog.registered"
      readonly owner: Owner
      readonly catalog: BuiltinCatalog | undefined
      readonly reply: () => void
    }
  | { readonly type: "catalog.unregistered"; readonly owner: Owner }
  | { readonly type: "catalog.loaded"; readonly owner: Owner; readonly attempt: number; readonly messages: Messages }
  | { readonly type: "catalog.failed"; readonly owner: Owner; readonly attempt: number }
  | { readonly type: "catalog.timed-out"; readonly owner: Owner; readonly attempt: number }

export type HostCommand<Owner = unknown> =
  | { readonly type: "queue-menubar" }
  | { readonly type: "publish-menubar" }
  | {
      readonly type: "load-catalog"
      readonly owner: Owner
      readonly attempt: number
      readonly load: HostCatalogLoader
      readonly timeoutMs: number
    }
  | { readonly type: "cancel-catalog-timer"; readonly owner: Owner }
  | { readonly type: "resolve-catalog-ready"; readonly replies: readonly (() => void)[] }

export type HostTransition<Owner = unknown> = {
  readonly state: HostState<Owner>
  readonly commands: readonly HostCommand<Owner>[]
}

export function createHostState<Owner = unknown>(locale: string): HostState<Owner> {
  return { nextAttempt: 1, menubarQueued: false, locale, catalogs: new Map() }
}

export function transitionHost<Owner = unknown>(
  state: HostState<Owner>,
  event: HostEvent<Owner>,
): HostTransition<Owner> {
  switch (event.type) {
    case "locale.changed":
    case "catalog.registered":
    case "catalog.unregistered":
    case "catalog.loaded":
    case "catalog.failed":
    case "catalog.timed-out":
      return transitionCatalogs(state, event)

    case "menubar.scheduled":
      if (state.menubarQueued) return unchanged(state)

      return { state: { ...state, menubarQueued: true }, commands: [{ type: "queue-menubar" }] }

    case "menubar.flushed":
      if (!state.menubarQueued) return unchanged(state)

      // While quitting the menu keeps its items, a kept plugin's among them; resuming publishes it again.
      return {
        state: { ...state, menubarQueued: false },
        commands: event.quitting ? [] : [{ type: "publish-menubar" }],
      }
  }
}

function unchanged<Owner>(state: HostState<Owner>): HostTransition<Owner> {
  return { state, commands: [] }
}

/** The plugin instance's copy in the app locale; English while its locale loads for the first time. */
export function selectCatalogMessages<Owner>(state: HostState<Owner>, owner: Owner): Messages {
  return state.catalogs.get(owner)?.messages ?? {}
}

type CatalogEvent<Owner> = Extract<
  HostEvent<Owner>,
  {
    type:
      | "locale.changed"
      | "catalog.registered"
      | "catalog.unregistered"
      | "catalog.loaded"
      | "catalog.failed"
      | "catalog.timed-out"
  }
>

// Each locale load carries an attempt, so a load a newer locale superseded (even one that switched back) never
// applies. A load that fails or hangs leaves English, and the instance's setup waits for its first copy either way.
function transitionCatalogs<Owner>(state: HostState<Owner>, event: CatalogEvent<Owner>): HostTransition<Owner> {
  switch (event.type) {
    case "catalog.registered": {
      const source = catalogSource(event.catalog, state.locale)

      if (source.kind === "sync")
        return {
          state: {
            ...state,
            catalogs: put(state.catalogs, event.owner, {
              status: "ready",
              catalog: event.catalog,
              messages: source.messages,
            }),
          },
          commands: [{ type: "resolve-catalog-ready", replies: [event.reply] }],
        }
      const attempt = state.nextAttempt

      return {
        state: {
          ...state,
          nextAttempt: attempt + 1,
          catalogs: put(state.catalogs, event.owner, {
            status: "loading",
            catalog: event.catalog,
            messages: event.catalog?.en ?? {},
            attempt,
            ready: event.reply,
          }),
        },
        commands: [loadCatalog(event.owner, attempt, source.load)],
      }
    }

    case "catalog.unregistered": {
      const entry = state.catalogs.get(event.owner)

      if (!entry) return unchanged(state)
      const catalogs = new Map(state.catalogs)
      catalogs.delete(event.owner)

      if (entry.status === "ready") return { state: { ...state, catalogs }, commands: [] }

      return publishWhenLoaded(
        {
          state: { ...state, catalogs },
          commands: [{ type: "cancel-catalog-timer", owner: event.owner }, ...waiting<Owner>(entry)],
        },
        !entry.ready,
      )
    }

    case "catalog.loaded":
    case "catalog.failed":
    case "catalog.timed-out": {
      const entry = state.catalogs.get(event.owner)

      if (entry?.status !== "loading" || entry.attempt !== event.attempt) return unchanged(state)
      const english = entry.catalog?.en ?? {}

      return publishWhenLoaded(
        {
          state: {
            ...state,
            catalogs: put(state.catalogs, event.owner, {
              status: "ready",
              catalog: entry.catalog,
              messages: event.type === "catalog.loaded" ? { ...english, ...event.messages } : english,
            }),
          },
          commands: [{ type: "cancel-catalog-timer", owner: event.owner }, ...waiting<Owner>(entry)],
        },
        !entry.ready,
      )
    }

    case "locale.changed": {
      if (event.locale === state.locale) return publishWhenLoaded({ state, commands: [] }, true)
      const commands: HostCommand<Owner>[] = []
      const replies: (() => void)[] = []
      const first = state.nextAttempt

      const catalogs = new Map(
        [...state.catalogs].map(([owner, entry], index): [Owner, HostCatalog] => {
          const source = catalogSource(entry.catalog, event.locale)
          const ready = entry.status === "loading" ? entry.ready : undefined

          if (source.kind === "async") {
            const attempt = first + index
            commands.push(loadCatalog(owner, attempt, source.load))

            // A running instance keeps its copy until the new locale loads.
            return [owner, { status: "loading", catalog: entry.catalog, messages: entry.messages, attempt, ready }]
          }

          if (entry.status === "loading") commands.push({ type: "cancel-catalog-timer", owner })

          if (ready) replies.push(ready)

          return [owner, { status: "ready", catalog: entry.catalog, messages: source.messages }]
        }),
      )

      return publishWhenLoaded(
        {
          state: { ...state, nextAttempt: first + state.catalogs.size, locale: event.locale, catalogs },
          commands: [...commands, ...(replies.length ? [{ type: "resolve-catalog-ready" as const, replies }] : [])],
        },
        true,
      )
    }
  }
}

type CatalogSource =
  | { readonly kind: "sync"; readonly messages: Messages }
  | { readonly kind: "async"; readonly load: HostCatalogLoader }

function catalogSource(catalog: BuiltinCatalog | undefined, locale: string): CatalogSource {
  const english = catalog?.en ?? {}
  const source = locale === "en" ? undefined : catalog?.[locale]

  if (!source) return { kind: "sync", messages: english }

  if (Predicate.isFunction(source)) return { kind: "async", load: source }

  return { kind: "sync", messages: { ...english, ...source } }
}

function loadCatalog<Owner>(owner: Owner, attempt: number, load: HostCatalogLoader): HostCommand<Owner> {
  return { type: "load-catalog", owner, attempt, load, timeoutMs: CATALOG_TIMEOUT_MS }
}

/** Lets an instance's setup run once its first copy settled, or once it went away. */
function waiting<Owner>(entry: HostCatalog): HostCommand<Owner>[] {
  return entry.status === "loading" && entry.ready ? [{ type: "resolve-catalog-ready", replies: [entry.ready] }] : []
}

function put<Owner>(catalogs: ReadonlyMap<Owner, HostCatalog>, owner: Owner, entry: HostCatalog) {
  return new Map(catalogs).set(owner, entry)
}

// The menubar shows running instances' copy, so it publishes once none of them still loads a locale. Instances whose
// setup waits for their first copy contribute no items yet.
function publishWhenLoaded<Owner>(next: HostTransition<Owner>, running: boolean): HostTransition<Owner> {
  if (!running) return next

  if ([...next.state.catalogs.values()].some((entry) => entry.status === "loading" && !entry.ready)) return next
  const queued = transitionHost<Owner>(next.state, { type: "menubar.scheduled" })

  return { state: queued.state, commands: [...next.commands, ...queued.commands] }
}
