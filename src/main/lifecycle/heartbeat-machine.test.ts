import { expect, test } from "bun:test"
import { VerificationError } from "@opencode/thape/desktop-client"
import { heartbeatTimeout, transitionHeartbeat } from "./heartbeat-machine"

const active = { status: "active", deadline: 1375, expires: 45000 } as const

test("a missed display deadline pauses until a fresh check succeeds", () => {
  const paused = transitionHeartbeat(active, { type: "deadline", at: 1375 })
  expect(paused.status).toBe("paused")
  const result = { type: "verified", at: 1580, deadline: 2094, expires: 45000 } as const
  // A busy main thread can deliver the old result before the overdue timer.
  expect(transitionHeartbeat(active, { ...result, recovery: false })).toEqual(paused)
  expect(transitionHeartbeat(active, { ...result, recovery: false, at: 1200 }).status).toBe("active")
  expect(transitionHeartbeat(paused, { ...result, recovery: true, deadline: 1580 })).toBe(paused)
  expect(transitionHeartbeat(paused, { ...result, recovery: false })).toBe(paused)
  expect(transitionHeartbeat(paused, { ...result, recovery: true })).toEqual({
    status: "active",
    deadline: 2094,
    expires: 45000,
  })
})

test("retries cannot extend recovery or revive a retired desktop or an expired grant", () => {
  for (const [expires, end] of [
    [2500, 2500],
    [45000, 6375],
  ]) {
    const paused = transitionHeartbeat({ ...active, expires }, { type: "deadline", at: 1400 })
    expect(paused).toEqual({ status: "paused", deadline: end })
    expect(transitionHeartbeat(paused, { type: "deadline", at: end - 1 })).toBe(paused)
    const result = { type: "verified", recovery: true, deadline: end + 1000, expires: 50000 } as const
    expect(transitionHeartbeat(paused, { ...result, at: end }).status).toBe("stopped")
    expect(transitionHeartbeat(paused, { type: "deadline", at: end }).status).toBe("stopped")
    const stopped = transitionHeartbeat(paused, { type: "stop" })
    expect(transitionHeartbeat(stopped, { ...result, at: 1600 })).toBe(stopped)
  }
})

test("only timing failures qualify for rechecking the same service", () => {
  const timeout = Object.assign(new Error(), { killed: true })
  const abort = Object.assign(new Error(), { code: "ABORT_ERR" })
  const denied = Object.assign(new Error(), { httpStatus: 401 })

  for (const [check, cause, expected] of [
    ["heartbeat-late", undefined, true],
    ["verification-timeout", undefined, true],
    ["relay-deadline", undefined, true],
    ["grant-request", abort, true],
    ["owner", timeout, true],
    ["owner", Object.assign(new Error(), { killed: false, code: 1 }), false],
    ["owner", new Error(), false],
    ["grant-request", denied, false],
    ["grant-denied", undefined, false],
    ["grant-expired", undefined, false],
    ["grant-missing", undefined, false],
    ["grant-response", undefined, false],
    ["scope", undefined, false],
    ["generation", undefined, false],
    ["instance", undefined, false],
    ["relay-binding", undefined, false],
  ] as const)
    expect(heartbeatTimeout(new VerificationError(check, 825, 1030, 823, cause))).toBe(expected)
})
