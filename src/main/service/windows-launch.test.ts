import { expect, jest, test } from "bun:test"
import { PassThrough } from "node:stream"
import { windowsLaunch } from "./windows-launch"

const owner = { pid: 1234, windowsStarted: "134123456789012345" }

const record = `${owner.pid} ${owner.windowsStarted}\n`

test("a Windows starter can finish its private receipt after registration", async () => {
  const pipe = new PassThrough()
  const started = windowsLaunch(pipe)

  pipe.write(record.slice(0, 3))
  const proof = started(owner)
  pipe.end(record.slice(3))
  expect(await proof).toBe(true)
})

test.each([
  ["empty", ""],
  ["incomplete", record.slice(0, -1)],
  ["malformed", "diagnostic\n" + record],
  ["duplicate", record.repeat(2)],
  ["oversized", record.repeat(100)],
  ["other child", record.replace("1234 ", "5678 ")],
  ["reused PID", record.replace("345\n", "346\n")],
])("a live helper with %s evidence cannot acknowledge settings", async (_, value) => {
  const pipe = new PassThrough()
  const started = windowsLaunch(pipe)

  pipe.end(value)
  expect(await started(owner)).toBe(false)
})

test("a losing attempt cannot borrow a prior receipt", async () => {
  const prior = new PassThrough()
  const current = new PassThrough()
  const first = windowsLaunch(prior)
  const second = windowsLaunch(current)

  prior.end(record)
  expect(await first(owner)).toBe(true)
  jest.useFakeTimers()

  try {
    // The loser has not even reached its lease attempt. Its pipe stays open.
    const proof = second(owner)
    jest.advanceTimersToNextTimer()
    expect(await proof).toBe(false)
    expect(current.destroyed).toBe(true)
  } finally {
    jest.useRealTimers()
  }
})
