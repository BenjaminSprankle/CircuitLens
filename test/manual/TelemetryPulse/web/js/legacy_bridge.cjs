function formatBadge(score) {
  if (score > 20) {
    return "HIGH";
  }
  return "NOMINAL";
}

function parseChannel(raw) {
  return String(raw || "default").trim();
}

module.exports = { formatBadge, parseChannel };

if (require.main === module) {
  console.log(formatBadge(25));
}
