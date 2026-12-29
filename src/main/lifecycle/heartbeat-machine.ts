import { VerificationError, type ready } from "@opencode/thape/desktop-client"

type Service = Pick<NonNullable<Awaited<ReturnType<typeof ready>>>, "timing" | "verify" | "suspend">

type Timing = ReturnType<Service["timing"]>

type State = ({ status: "active" } & Timing) | { status: "paused"; deadline: number } | { status: "stopped" }

type Event =
  | { type: "deadline"; at: number }
  | ({ type: "verified"; at: number; recovery: boolean } & Timing)
  | { type: "stop" }

export function transitionHeartbeat(state: State, event: Event): State {
  if (state.status === "stopped") return state

  if (event.type === "stop") return { status: "stopped" }

  if (event.at >= state.deadline) {
    if (state.status === "paused") return { status: "stopped" }
    // Recovery time is spent with the display and relay disabled. It never
    // extends either the local authorization or the last known service grant.
    const deadline = Math.min(state.deadline + 5000, state.expires)

    return event.at < deadline ? { status: "paused", deadline } : { status: "stopped" }
  }

  if (event.type === "deadline" || event.recovery !== (state.status === "paused")) return state

  if (event.deadline <= event.at) return state

  return { status: "active", deadline: event.deadline, expires: event.expires }
}

export function heartbeatTimeout(error?: Error) {
  if (!(error instanceof VerificationError)) return false

  if (error.check === "heartbeat-late" || error.check === "verification-timeout" || error.check === "relay-deadline")
    return true

  const cause = error.cause

  if (!(cause instanceof Error)) return false

  if (error.check === "grant-request") return "code" in cause && cause.code === "ABORT_ERR"

  // execFile reports a killed child for its timeout. A normal nonzero exit
  // means the helper could not confirm ownership and must remain terminal.
  return error.check === "owner" && "killed" in cause && cause.killed === true
}

export function watchHeartbeat(
  service: Service,
  host: {
    pause: () => void
    resume: () => void
    lock: (reason: string, error?: Error) => void
  },
) {
  let state: State = { status: "active", ...service.timing() }
  let deadline: NodeJS.Timeout
  let poll: NodeJS.Timeout
  // Startup also waits for its first full heartbeat before opening the workspace.
  const waiting = new Set<() => void>()

  function arm() {
    if (state.status === "stopped") return
    clearTimeout(deadline)
    deadline = setTimeout(expire, Math.max(0, state.deadline - Date.now())).unref()
  }

  function dispatch(event: Event) {
    const before = state
    state = transitionHeartbeat(state, event)

    if (state === before) {
      if (event.type === "verified" && state.status !== "active") service.suspend()

      return
    }

    if (state.status === "stopped") {
      clearTimeout(deadline)
      clearTimeout(poll)
      service.suspend()

      if (event.type !== "stop") host.lock("display-deadline")
    } else {
      arm()

      if (state.status === "paused") {
        service.suspend()
        host.pause()
      }

      if (before.status === "paused") host.resume()
    }

    if (state.status !== "paused") {
      waiting.forEach((resolve) => resolve())
      waiting.clear()
    }
  }

  function expire() {
    const before = state
    dispatch({ type: "deadline", at: Date.now() })

    if (state === before) arm()
  }

  async function check() {
    const start = Date.now()
    dispatch({ type: "deadline", at: start })

    if (state.status === "stopped") return
    const recovery = state.status === "paused"

    try {
      // Only a new check started behind the closed display can reauthorize it.
      await service.verify(recovery)
      dispatch({ type: "verified", at: Date.now(), recovery, ...service.timing() })
    } catch (error) {
      if (!(error instanceof Error) || !heartbeatTimeout(error)) {
        dispatch({ type: "stop" })

        return host.lock("heartbeat", error instanceof Error ? error : undefined)
      }

      dispatch({ type: "deadline", at: Date.now() })
    }

    // The previous check's work already consumed part of the next display window.
    // Keep a 250 ms cadence without allowing overlapping owner checks.
    schedule(start)
  }

  function schedule(start: number) {
    if (state.status === "stopped") return
    poll = setTimeout(() => void check(), Math.max(0, start + 250 - Date.now())).unref()
  }

  arm()
  const started = new Promise<void>((resolve) => waiting.add(resolve))
  void check()

  return {
    expire,
    async wait() {
      await started
      dispatch({ type: "deadline", at: Date.now() })

      if (state.status === "paused") return new Promise<void>((resolve) => waiting.add(resolve))
    },
    stop: () => dispatch({ type: "stop" }),
  }
}
