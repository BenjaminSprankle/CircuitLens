#pragma once

#include "sf/common/types.hpp"
#include "sf/dsp/filter.hpp"
#include "sf/routing/graph.hpp"

#include <functional>
#include <vector>

namespace sf::engine {

using AnomalyCallback = std::function<void(std::uint32_t channel_id, double score)>;

struct PipelineReport {
    sf::common::SignalStats stats;
    double route_cost;
    std::size_t anomalies_detected;
};

class SignalPipeline {
public:
    SignalPipeline(double anomaly_threshold, int node_count);

    void set_anomaly_callback(AnomalyCallback callback);
    void register_route(int from_node, int to_node, double latency_ms, double capacity_mbps);

    PipelineReport process_frame(const std::vector<sf::common::FrameSample>& frames,
                                 int src_node,
                                 int dst_node);

    void reset_state() noexcept;

private:
    double threshold_;
    sf::dsp::KalmanSmoother smoother_;
    sf::routing::TopologyGraph topology_;
    sf::routing::LatencyCostModel cost_model_;
    AnomalyCallback on_anomaly_;
};

}  // namespace sf::engine
