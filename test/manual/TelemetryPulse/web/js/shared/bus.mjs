export { formatTrend as formatSummary } from "../metrics/calculator.mjs";

export class EventBus {
  constructor(channel) {
    this.channel = channel;
  }

  publish(topic, payload) {
    return `${this.channel}:${topic}:${String(payload)}`;
  }
}

export function publishEvent(topic, payload) {
  const bus = new EventBus("global");
  return bus.publish(topic, payload);
}
