import type { ViewState } from "./types.js";
import { formatTag } from "./format.mts";

function useEffect(fn: () => void, _deps: unknown[]): void {
  fn();
}

export function MetricBadge({ label, value }: { label: string; value: number }) {
  return <span>{formatTag(label, value)}</span>;
}

export function DashboardPanel({ state, onSelect }: { state: ViewState; onSelect: (msg: string) => void }) {
  useEffect(() => {
    onSelect(state.title);
  }, [state.title]);

  return (
    <section>
      <MetricBadge label={state.title} value={state.score} />
    </section>
  );
}
