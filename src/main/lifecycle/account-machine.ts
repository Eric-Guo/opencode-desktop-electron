export type State = { status: "open" } | { status: "signing"; pending: Promise<void> } | { status: "locked" }

type Event = { type: "begin"; pending: Promise<void> } | { type: "settled" } | { type: "retire" }

export function transition(state: State, event: Event): State {
  if (state.status === "locked") return state

  if (event.type === "retire") return { status: "locked" }

  if (event.type === "begin" && state.status === "open") return { status: "signing", pending: event.pending }

  if (event.type === "settled" && state.status === "signing") return { status: "open" }

  return state
}

// Only "ready" permits the waiting launcher to reselect and validate the
// active enrollment. No other exit (including a generic 78) requests login.
export const enrollmentExit = { ready: 0, cancelled: 2, busy: 75, failed: 78 } as const

export function startupAction(response: number, lite: boolean) {
  if (response === 0) return lite ? "retry" : "relaunch"

  if (response === 2) return "logout"

  return "quit"
}
