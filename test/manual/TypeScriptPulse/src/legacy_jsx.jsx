import { formatTag } from "./format.mts";

export function LegacyBadge({ count }) {
  const label = formatTag("jsx", count);
  return `<span class="badge">${label}</span>`;
}
