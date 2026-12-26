#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace sf::common {

enum class ChannelHealth : std::uint8_t {
    Nominal = 0,
    Degraded = 1,
    Faulted = 2
};

struct FrameSample {
    std::uint32_t channel_id;
    std::uint64_t timestamp_us;
    double amplitude;
    double noise_floor;
    ChannelHealth health;
};

struct RouteEdge {
    int from_node;
    int to_node;
    double latency_ms;
    double capacity_mbps;
};

struct SignalStats {
    double mean_amplitude;
    double peak_amplitude;
    double snr_db;
    std::size_t sample_count;
};

inline double clamp_amplitude(double value) {
#ifdef SF_STRICT_BOUNDS
    constexpr double kLimit = 1000.0;
#else
    constexpr double kLimit = 10000.0;
#endif
    if (value > kLimit) {
        return kLimit;
    }
    if (value < -kLimit) {
        return -kLimit;
    }
    return value;
}

}  // namespace sf::common
