import { VerificationError, type ready } from "@opencode/thape/desktop-client"

type Service = Pick<NonNullable<Awaited<ReturnType<typeof ready>>>, "timing" | "verify" | "suspend">

type Timing = ReturnType<Service["timing"]>

type State = ({ status: "active" } & Timing) | { status: "paused"; deadline: number } | { status: "stopped" }

type Event =
  | { type: "deadline" | "interrupt"; at: number }
  | ({ type: "verified"; at: number; recovery: boolean } & Timing)
  | { type: "stop" }

export function transitionHeartbeat(state: State, event: Event): State {
  if (state.status === "stopped") return state

  if (event.type === "stop") return { status: "stopped" }

  if (event.at >= state.deadline || (state.status === "active" && event.type === "interrupt")) {
    if (state.status === "paused" || event.at >= state.expires) return { status: "stopped" }

    // The workspace and relay stay disabled. Neither a delayed timer nor a
    // retry can move recovery past the last grant verified before the pause.
    return { status: "paused", deadline: state.expires }
  }

  if (event.type !== "verified" || event.recovery !== (state.status === "paused")) return state

  if (event.deadline <= event.at) return state

  return { status: "active", deadline: event.deadline, expires: event.expires }
}

export function recoverableHeartbeat(error?: Error) {
  if (!(error instanceof VerificationError)) return false

  if (error.check === "heartbeat-late" || error.check === "verification-timeout" || error.check === "relay-deadline")
    return true

  const cause = error.cause

  if (!(cause instanceof Error)) return false

  const code = "code" in cause ? cause.code : undefined

  if (error.check === "grant-request" || error.check === "relay-request")
    return (
      code === "ABORT_ERR" ||
      code === "ECONNRESET" ||
      code === "EPIPE" ||
      code === "ETIMEDOUT" ||
      code === "ECONNREFUSED"
    )

  // A nonzero exit or a mismatched identity remains terminal, however long it took.
  return error.check === "owner" && (code === "ABORT_ERR" || ("killed" in cause && cause.killed === true))
}

export function watchHeartbeat(
  service: Service,
  host: {
    pause: (timing: { reason: string; lateMs: number; recoveryMs: number }) => void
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

      if (state.status === "paused" && before.status === "active" && event.type !== "stop") {
        service.suspend()
        host.pause({
          reason: event.type === "interrupt" ? "relay" : "display-deadline",
          lateMs: Math.max(0, event.at - before.deadline),
          recoveryMs: state.deadline - event.at,
        })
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
      if (!(error instanceof Error) || !recoverableHeartbeat(error)) {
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
    interrupt: () => dispatch({ type: "interrupt", at: Date.now() }),
    async wait() {
      await started
      dispatch({ type: "deadline", at: Date.now() })

      if (state.status === "paused") return new Promise<void>((resolve) => waiting.add(resolve))
    },
    stop: () => dispatch({ type: "stop" }),
  }
}
