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
