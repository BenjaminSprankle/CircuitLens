// Isolated safe JavaScript F5 exception demo for TelemetryPulse.
function divideSignal(total, count) {
  if (count === 0) {
    throw new Error("TelemetryPulse intentional JS F5 exception demo (count === 0)");
  }
  return total / count;
}

function main() {
  return divideSignal(100, 0);
}

main();
