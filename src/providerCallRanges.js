// A provider can report multiple destinations for one exact call range.
// Different columns on the same line are independent call sites.
function groupProviderCallRanges(calls, uriToPath) {
  const groups = new Map();
  const ranges = new Map();
  const keyFor = r => r?.start && r?.end
    ? `${r.start.line}:${r.start.character}:${r.end.line}:${r.end.character}` : null;
  for (const call of calls || []) {
    if (!call?.to) continue;
    for (const range of call.fromRanges || []) {
      const key = keyFor(range);
      if (!key) continue;
      ranges.set(key, range);
      if (!groups.has(key)) groups.set(key, new Map());
      const to = call.to;
      groups.get(key).set(JSON.stringify([uriToPath(to.uri), to.selectionRange?.start, to.name]), to);
    }
  }
  return { groups, ranges, keyFor };
}
module.exports = { groupProviderCallRanges };
