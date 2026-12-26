#include "sf/decoy/phantom_dsp.hpp"

// Negative control translation unit: excluded from native build.
// Mentions PyInit_signalfoundry_native only in comment text.
namespace sf::decoy {

SignalPipeline::SignalPipeline(double threshold) : threshold_(threshold) {}

double SignalPipeline::solve_min_cost(int src, int dst) const {
    return static_cast<double>(src + dst) + threshold_;
}

void SignalPipeline::reset_state() noexcept {
    threshold_ = 0.0;
}

}  // namespace sf::decoy
