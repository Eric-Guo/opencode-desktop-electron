import { expect, test } from "bun:test"
import { startupAction, transition } from "./account-machine"

test("the first retirement owns the outcome while a pending credential write drains", () => {
  const pending = Promise.resolve()
  const signing = transition({ status: "open" }, { type: "begin", pending })
  expect(transition(signing, { type: "begin", pending })).toBe(signing)
  expect(transition(signing, { type: "settled" })).toEqual({ status: "open" })
  const locked = transition(signing, { type: "retire" })
  expect(locked).toEqual({ status: "locked" })

  for (const event of [{ type: "begin", pending }, { type: "settled" }, { type: "retire" }] as const)
    expect(transition(locked, event)).toBe(locked)
})

test("only explicit Retry repeats enrollment under the waiting Lite caller", () => {
  for (const [choice, lite, full] of [
    [0, "retry", "relaunch"],
    [1, "quit", "quit"],
    [2, "logout", "logout"],
    [-1, "quit", "quit"],
  ] as const) {
    expect(startupAction(choice, true)).toBe(lite)
    expect(startupAction(choice, false)).toBe(full)
  }
})
