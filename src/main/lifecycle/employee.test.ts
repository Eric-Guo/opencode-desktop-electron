import { expect, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sigmaService } from "../../shared/sigma.mjs"

// Run the real main entry and enrollment loop in a private macOS profile.
// A rejected key after Retry must reach the form under the original caller.
test.skipIf(process.platform === "win32").each([
  { name: "fresh", key: "", events: [] },
  { name: "retry", key: "fixture", events: ["503", "retry", "401"] },
])("Lite enrollment requests the account dialog before cancellation ($name)", async (input) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lite-account-")))
  const main = join(import.meta.dir, "..")

  try {
    const host = await Bun.build({
      entrypoints: [join(main, "index.ts")],
      target: "node",
      define: {
        // POSIX hosts can exercise the private macOS profile without a Windows adapter.
        "process.platform": '"darwin"',
        "import.meta.env.OPENCODE_CHANNEL": '"dev"',
        "import.meta.env.OPENCODE_SIGMA_MANAGED": "true",
        "import.meta.env.OPENCODE_DESKTOP_EXTENSION": "true",
      },
      files: {
        [require.resolve("electron")]: await Bun.file(join(main, "../../test/fixture/account-host.mjs")).text(),
        [require.resolve("electron-log/main.js")]: "export default {}",
        [join(main, "desktop.ts")]: "throw Error('Full')",
        [join(main, "windows/scheme.ts")]: "export function registerRendererScheme() {}",
        [join(main, "windows/protocol.ts")]: "export function registerRendererProtocol() {}",
        [join(main, "windows/early.ts")]: "export function createEarlyWindow() { throw Error('Full') }",
        [join(main, "storage/snapshot.ts")]: "export function registerStorageSnapshotHandler() {}",
        [join(main, "service/sidecar-probe.ts")]: "export function startSidecarProbe() {}",
        [join(main, "storage/store.ts")]: "export function getStore() { throw Error('storage') }",
      },
      plugins: [
        {
          name: "desktop-extension",
          setup(build) {
            build.onResolve({ filter: /^#desktop-main-extension$/ }, () => ({ path: join(main, "extension.ts") }))
          },
        },
      ],
    })

    await Bun.write(join(home, "main.mjs"), host.outputs[0]!)

    const image = async (path: string) => {
      await Bun.write(join(home, "sigma-lite", path), "fixture")

      return { path, sha256: new Bun.CryptoHasher("sha256").update("fixture").digest("hex") }
    }

    await Bun.write(
      join(home, "sigma-lite/lite-build.json"),
      JSON.stringify({
        version: "0.0.0-dev-1",
        appID: "ai.opencode.desktop",
        target: "darwin-" + process.arch,
        runtime: await image("node"),
        adapter: await image("sigma-mac"),
        service: await image("../" + sigmaService(false)),
      }),
    )

    const result = Bun.spawnSync(
      [process.env.OPENCODE_DESKTOP_NODE ?? Bun.which("node")!, "main.mjs", "--sigma-lite-enroll"],
      {
        cwd: home,
        timeout: 5000,
        env: { HOME: home, SHELL: "/usr/bin/false", THAPE_SSO_BEARER_API_KEY: input.key },
      },
    )

    expect(result.stdout.toString().trim().split("\n"), result.stderr.toString()).toEqual([
      "lock",
      ...input.events,
      "oc://renderer/index.html?enroll",
      "desktop-tabs-account",
    ])
    expect(result.exitCode).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
