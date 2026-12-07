const FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 30_000;

type State = {
  failures: number;
  retryAt: number;
  probing: boolean;
};
type Outcome = "progress" | "timeout" | "neutral";

export function createOpenRouterRouteCircuit(now = () => performance.now()) {
  const routes = new Map<string, State>();

  return {
    begin(route: string): ((outcome: Outcome) => void) | null {
      let state = routes.get(route);
      if (!state) {
        state = { failures: 0, retryAt: 0, probing: false };
        routes.set(route, state);
      }
      const probe = state.retryAt !== 0;
      if (probe && (now() < state.retryAt || state.probing)) return null;
      if (probe) state.probing = true;

      const acquired = state;
      return (outcome: Outcome) => {
        // A completion from before the circuit opened cannot end a cooldown.
        if (routes.get(route) !== acquired) return;
        if (probe) acquired.probing = false;
        if (outcome === "progress") {
          if (probe) routes.delete(route);
          else acquired.failures = 0;
        } else if (outcome === "timeout" && (probe || ++acquired.failures >= FAILURE_THRESHOLD)) {
          routes.set(route, { failures: 0, retryAt: now() + COOLDOWN_MS, probing: false });
        }
      };
    },
  };
}
