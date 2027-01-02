import { expect, test } from "bun:test"

const flag = "--sigma-lite-enroll"

test.each([
  { name: "managed shortcut", packaged: true, managed: true, argv: ["SigmaAgents", flag], expected: true },
  { name: "ordinary Full launch", packaged: true, managed: true, argv: ["SigmaAgents"], expected: false },
  {
    name: "near matches",
    packaged: true,
    managed: true,
    argv: ["--sigma-lite-enroll=true", "--sigma-lite-enrollment"],
    expected: false,
  },
  { name: "unpackaged app", packaged: false, managed: true, argv: [flag], expected: false },
  { name: "unmanaged build", packaged: true, managed: false, argv: [flag], expected: false },
  { name: "missing build flag", packaged: true, managed: undefined, argv: [flag], expected: false },
])("Lite enrollment returns $expected for $name", async (input) => {
  const build = await Bun.build({
    entrypoints: [import.meta.dir + "/constants.ts"],
    target: "node",
    files: {
      [require.resolve("electron")]: `export const app = { isPackaged: ${input.packaged}, getVersion: () => "1" }`,
    },
    define: {
      "import.meta.env.OPENCODE_CHANNEL": '"dev"',
      "import.meta.env.OPENCODE_SIGMA_MANAGED": String(input.managed),
    },
  })

  const source = Buffer.from(await build.outputs[0].arrayBuffer())
  const { liteEnrollment } = await import("data:text/javascript;base64," + source.toString("base64"))
  expect(liteEnrollment(input.argv)).toBe(input.expected)
})
