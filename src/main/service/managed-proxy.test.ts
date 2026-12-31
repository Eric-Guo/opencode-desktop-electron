import { expect, test } from "bun:test"
import path from "node:path"
import { liteCommands } from "../native/lite-commands"
import { createProxySettings } from "../proxy-settings"
import { openDatabase } from "../storage/database"
import { createStateStore } from "../storage/state"
import { macProxyEnvironment, managedProxy } from "./managed-proxy"

test("macOS static proxy settings supply enabled routes and bypasses", () => {
  expect(
    macProxyEnvironment(`<dictionary> {
  ExceptionsList : <array> {
    0 : *.internal.test
    1 : localhost
  }
  HTTPEnable : 0
  HTTPProxy : unused.test
  HTTPPort : 8080
  HTTPSEnable : 1
  HTTPSProxy : proxy.test
  HTTPSPort : 8888
  SOCKSEnable : 1
  SOCKSProxy : ::1
  SOCKSPort : 1080
}`),
  ).toEqual({
    https_proxy: "http://proxy.test:8888",
    all_proxy: "socks5://[::1]:1080",
    no_proxy: "*.internal.test,localhost",
  })
})

test("managed launch applies only proxy variables and recognizes a retained service after a settings change", async () => {
  const database = openDatabase(":memory:")
  const state = createStateStore(database.db)
  const env = { HTTPS_PROXY: "http://launch.test:8100", NO_PROXY: "internal.test", PRIVATE_KEY: "private" }

  try {
    const initial = await managedProxy(state, env)
    expect(initial.environment.https_proxy).toBe(env.HTTPS_PROXY)
    expect(initial.environment.NO_PROXY).toContain("localhost")
    expect(initial.environment.NO_PROXY).toContain("internal.test")
    expect(initial.environment.PRIVATE_KEY).toBeUndefined()
    initial.applied("started")
    expect((await managedProxy(state, env)).changed).toBe(false)
    const changed = await managedProxy(state, { HTTPS_PROXY: "http://new.test" })
    expect(changed.changed).toBe(true)
    expect(changed.reason).toBe("proxy-environment")
    createProxySettings(state).set({ mode: "manual", url: "http://saved.test:8111", bypass: "saved.test" })
    const manual = await managedProxy(state, env)
    expect(manual.changed).toBe(true)
    expect(manual.reason).toBe("proxy-settings")
    expect(manual.environment.HTTPS_PROXY).toBe("http://saved.test:8111")
    expect(manual.environment.no_proxy).toContain("saved.test")
    expect(createProxySettings(state).pending()).toBe(true)
    manual.applied("started")
    expect(createProxySettings(state).pending()).toBe(false)
    createProxySettings(state).set({ mode: "direct" })
    const direct = await managedProxy(state, env)
    expect(direct.environment.HTTPS_PROXY).toBe("")
    expect(direct.environment.NO_PROXY).toContain("*")
  } finally {
    state.close()
    database.close()
  }
})

test("the Full menu launches Lite with the same proxy routes without forwarding the rest of the environment", async () => {
  const database = openDatabase(":memory:")
  const state = createStateStore(database.db)
  const env = {
    HTTPS_PROXY: "http://launch.test:8100",
    all_proxy: "socks5://fallback.test:8110",
    NO_PROXY: "internal.test",
    no_proxy: "local.test",
    NODE_OPTIONS: "--inspect",
    THAPE_SSO_BEARER_API_KEY: "private",
  }

  try {
    const owner = await managedProxy(state, env)
    owner.applied("started")
    const commands = liteCommands("resources", "managed", env)
    const peer = await managedProxy(state, commands.launch.env)
    expect(peer.reason).toBeUndefined()
    expect(peer.environment).toEqual(owner.environment)
    expect(commands.launch.args).toEqual([path.join("resources", "sigma-lite", "sigma-lite.mjs"), "managed"])
    expect(commands.focus.env).not.toHaveProperty("HTTPS_PROXY")
    for (const command of [commands.focus, commands.launch]) {
      expect(command.env).not.toHaveProperty("NODE_OPTIONS")
      expect(command.env).not.toHaveProperty("THAPE_SSO_BEARER_API_KEY")
    }
  } finally {
    state.close()
    database.close()
  }
})

test("either launcher joins a retained owner when only bypass order and aliases differ", async () => {
  const database = openDatabase(":memory:")
  const state = createStateStore(database.db)
  const route = "proxy.test"
  const hosts = ["one", "two"].map((name) => name + ".test")
  const inherited = { HTTPS_PROXY: route, NO_PROXY: [...hosts, hosts[0]].join(";") }
  const discovered = { https_proxy: route, no_proxy: hosts.toReversed().join(",") }

  try {
    for (const [first, second] of [
      [inherited, discovered],
      [discovered, inherited],
    ]) {
      const owner = await managedProxy(state, first)
      owner.applied("started")
      const peer = await managedProxy(state, second)
      expect(peer.changed).toBe(false)
      expect(peer.reason).toBeUndefined()
      expect(peer.environment).toEqual(owner.environment)
      expect((await managedProxy(state, { ...inherited, NO_PROXY: hosts[0] })).changed).toBe(true)
    }
  } finally {
    state.close()
    database.close()
  }
})

test.skipIf(process.platform !== "darwin")(
  "macOS system proxy survives shell and GUI launches in either order",
  async () => {
    const database = openDatabase(":memory:")
    const state = createStateStore(database.db)
    const shell = { NO_PROXY: "shell.test", no_proxy: "lower.test" }

    try {
      for (const [first, second] of [
        [shell, {}],
        [{}, shell],
      ]) {
        const owner = await managedProxy(state, first)
        owner.applied("started")
        const peer = await managedProxy(state, second)
        expect(peer.changed).toBe(false)
        expect(peer.environment).toEqual(owner.environment)
      }

      const websocket = await managedProxy(state, { ...shell, WSS_PROXY: "http://ws.test" })
      expect(websocket.reason).toBe("proxy-environment")
      expect(websocket.environment.wss_proxy).toBe("http://ws.test")
      expect(websocket.environment.no_proxy).toContain("shell.test")
      expect(websocket.environment.no_proxy).toContain("lower.test")
    } finally {
      state.close()
      database.close()
    }
  },
)

test("joining a concurrent winner leaves a newer setting pending", async () => {
  const database = openDatabase(":memory:")
  const state = createStateStore(database.db)

  try {
    const owner = await managedProxy(state, { ALL_PROXY: "proxy.test" })
    createProxySettings(state).set({ mode: "direct" })
    const peer = await managedProxy(state, {})
    owner.applied("started")
    const launched = state.get("opencode.proxy", "service")
    peer.applied("joined")
    expect(createProxySettings(state).pending()).toBe(true)
    expect(state.get("opencode.proxy", "service")).toBe(launched)
  } finally {
    state.close()
    database.close()
  }
})
