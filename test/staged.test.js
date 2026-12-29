import { expect, test } from "bun:test"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

test("staged verifies both images synchronously with one bounded buffer and closes on failure", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-")))

  try {
    const stage = path.join(root, "sigma-lite")
    mkdirSync(stage)
    const bundle = path.join(stage, "managed.mjs")
    execFileSync("bun", [
      "build",
      "--target=node",
      "--outfile",
      bundle,
      path.resolve(import.meta.dir, "../src/main/service/managed.ts"),
    ])
    const chunk = 256 * 1024
    const sizes = [0, 1, chunk - 1, chunk, chunk + 1, 3 * chunk + 3, 256, 0]

    function image(name, size) {
      const data = Buffer.from(Uint8Array.from({ length: size }, (_, i) => i % 256))
      writeFileSync(path.resolve(stage, name), data)

      return { path: name, sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex") }
    }

    for (const [index, size] of sizes.entries()) {
      const adapter = image(process.platform === "win32" ? "sigma-windows.exe" : "sigma-mac", size)
      const service = image("../opencode-cli", sizes.at(-1 - index))
      writeFileSync(path.join(stage, "lite-build.json"), JSON.stringify({ version: "dev", adapter, service }))

      for (const failure of index ? [""] : ["", "open", "read"]) {
        const result = spawnSync(
          "node",
          [
            "--import",
            path.join(import.meta.dir, "fixture/bounded.mjs"),
            "--input-type=module",
            "-e",
            'import { staged } from "./managed.mjs"; console.log(staged(process.cwd()).version)',
          ],
          {
            cwd: stage,
            encoding: "utf8",
            env: {
              ...process.env,
              IMAGES: [adapter, service].map((x) => path.resolve(stage, x.path)).join("|"),
              FAIL: failure,
            },
          },
        )

        if (failure) {
          expect(result.stderr).toContain(failure + " failed")
          expect(result.stderr).not.toContain("AssertionError")
          expect(result.status).not.toBe(0)
          continue
        }

        expect(result.stderr).toBe("")
        expect(result.status).toBe(0)
        expect(result.stdout.trim()).toBe("dev")
      }
    }
  } finally {
    rmSync(root, { recursive: true })
  }
})

test("the packaged supervisor binds Windows release receipts to its compiled version", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "managed-release-")))
  const stage = path.join(root, "sigma-lite")
  const { sigmaService, sigmaVersion } = await import("../src/shared/sigma.mjs")
  const dev = "0.0.0-dev-1234.2"

  try {
    mkdirSync(stage)

    for (const release of [sigmaVersion, ""]) {
      execFileSync("bun", [
        "build",
        "--target=node",
        "--outfile",
        path.join(stage, "managed.mjs"),
        "--define",
        "__SIGMA_WINDOWS_RELEASE__=" + JSON.stringify(release),
        path.resolve(import.meta.dir, "../src/main/service/managed.ts"),
      ])

      for (const [platform, arch, version, packaged, valid] of [
        ["win32", "x64", sigmaVersion, true, !!release],
        ["win32", "x64", dev, true, !release],
        ["win32", "x64", sigmaVersion + ".1", true, false],
        ["win32", "x64", dev, false, !release],
        ["win32", "arm64", sigmaVersion, true, false],
        ["darwin", "arm64", sigmaVersion, true, false],
        ["darwin", "arm64", dev, true, !release],
      ]) {
        const windows = platform === "win32"

        function image(name) {
          writeFileSync(path.resolve(stage, name), name)

          return { path: name, sha256: new Bun.CryptoHasher("sha256").update(name).digest("hex") }
        }

        const receipt = {
          version,
          target: platform + "-" + arch,
          appID: "ai.opencode.desktop",
          service: image("../" + (packaged ? sigmaService(windows) : "opencode-cli")),
          adapter: image(windows ? "sigma-windows.exe" : "sigma-mac"),
          runtime: packaged ? image("node.exe") : undefined,
        }

        writeFileSync(path.join(stage, "lite-build.json"), JSON.stringify(receipt))

        // Simulate the target OS only inside this disposable Node process.
        const result = spawnSync(
          "node",
          [
            "--input-type=module",
            "-e",
            `
          Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} })
          Object.defineProperty(process, "arch", { value: ${JSON.stringify(arch)} })
          const { staged } = await import("./managed.mjs")
          console.log(staged(process.cwd()).version)
        `,
          ],
          {
            cwd: stage,
            encoding: "utf8",
            env: { ...process.env, OPENCODE_VERSION: version, SIGMA_WINDOWS_RELEASE: "1" },
          },
        )

        if (!valid) expect(result.stderr).toContain("Incompatible managed desktop build")
        expect(result.status).toBe(valid ? 0 : 1)

        if (valid) expect(result.stdout.trim()).toBe(version)
      }
    }
  } finally {
    rmSync(root, { recursive: true })
  }
})
