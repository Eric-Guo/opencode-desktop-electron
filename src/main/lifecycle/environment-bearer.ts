import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { getUserShell } from "../service/shell-env"

// Finder launches don't inherit shell exports. Read just this key without
// importing the login environment into the managed desktop or its shell cache.
export async function environmentBearer(inherited?: string) {
  if (inherited?.trim()) return inherited.trim()
  if (process.platform !== "darwin") return

  const result = await promisify(execFile)(
    getUserShell(),
    ["-il", "-c", "printf '\\000'; /usr/bin/printenv THAPE_SSO_BEARER_API_KEY"],
    { timeout: 5000, maxBuffer: 65536 },
  ).catch(() => undefined)

  return result?.stdout.split("\0")[1]?.trim()
}
