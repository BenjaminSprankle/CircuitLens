export function computeTrend(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += Number(values[i] || 0);
  }
  return sum / values.length;
}

export function formatTrend(value) {
  return `Trend ${Number(value || 0).toFixed(2)}`;
}
