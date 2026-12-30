import type { Readable } from "node:stream"

// One private pipe per contender. Require EOF so a prefix or duplicate cannot
// impersonate a complete receipt. A decimal FILETIME exceeds JS integer precision.
export function windowsLaunch(output: Readable | null) {
  const receipt = output && readReceipt(output).catch(() => undefined)

  return async (info: { pid: number; windowsStarted?: string }) => {
    if (!output || !info.windowsStarted || !/^[1-9]\d*$/.test(info.windowsStarted)) return false

    // Registration can win the race with pipe delivery. Bound only the remaining
    // wait after ready, using the same budget as the Windows owner check.
    const timer = setTimeout(() => output.destroy(), 750)
    const record = await receipt
    clearTimeout(timer)

    return record === `${info.pid} ${info.windowsStarted}\n`
  }
}

async function readReceipt(output: Readable) {
  let record = ""

  for await (const chunk of output.setEncoding("latin1")) {
    record += chunk

    if (record.length > 32) return
  }

  return record
}
