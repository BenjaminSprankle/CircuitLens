#include "sf/engine/pipeline.hpp"

#include <cmath>

namespace sf::engine {

SignalPipeline::SignalPipeline(double anomaly_threshold, int node_count)
    : threshold_(anomaly_threshold),
      smoother_(0.02, 0.15),
      topology_(node_count),
      cost_model_(250.0) {}

void SignalPipeline::set_anomaly_callback(AnomalyCallback callback) {
    on_anomaly_ = std::move(callback);
}

void SignalPipeline::register_route(int from_node, int to_node, double latency_ms, double capacity_mbps) {
    topology_.add_edge(sf::common::RouteEdge{from_node, to_node, latency_ms, capacity_mbps});
}

PipelineReport SignalPipeline::process_frame(const std::vector<sf::common::FrameSample>& frames,
                                             int src_node,
                                             int dst_node) {
    std::size_t anomalies = 0;
    for (const auto& sample : frames) {
        const double filtered = smoother_.apply(sample.amplitude);
        const double residual = std::abs(sample.amplitude - filtered);
        if (residual > threshold_ || sample.health == sf::common::ChannelHealth::Faulted) {
            ++anomalies;
            if (on_anomaly_) {
                on_anomaly_(sample.channel_id, residual);
            }
        }
    }
    const sf::common::SignalStats stats = smoother_.summarize(frames);
    const double cost = topology_.solve_min_cost(src_node, dst_node, cost_model_);
    return PipelineReport{stats, cost, anomalies};
}

void SignalPipeline::reset_state() noexcept {
    smoother_.reset_state();
}

}  // namespace sf::engine
