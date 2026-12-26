#include "sf/engine/pipeline.hpp"

#include <cassert>
#include <iostream>
#include <vector>

int main() {
    sf::engine::SignalPipeline pipeline(12.0, 5);
    int cb_hits = 0;
    pipeline.set_anomaly_callback([&cb_hits](std::uint32_t, double) {
        ++cb_hits;
    });
    pipeline.register_route(0, 1, 2.5, 100.0);
    pipeline.register_route(1, 3, 4.0, 200.0);
    pipeline.register_route(0, 2, 1.5, 50.0);
    pipeline.register_route(2, 3, 2.0, 250.0);

    std::vector<sf::common::FrameSample> batch{
        {1, 1000, 10.0, 0.2, sf::common::ChannelHealth::Nominal},
        {1, 2000, 48.0, 0.3, sf::common::ChannelHealth::Degraded},
        {2, 3000, 12.0, 0.2, sf::common::ChannelHealth::Faulted},
    };

    const auto report = pipeline.process_frame(batch, 0, 3);
    assert(report.stats.sample_count == 3);
    assert(report.route_cost > 0.0);
    assert(report.anomalies_detected >= 2);
    assert(cb_hits == static_cast<int>(report.anomalies_detected));

    std::cout << "native_smoke OK cost=" << report.route_cost
              << " anomalies=" << report.anomalies_detected << "\n";
    return 0;
}
