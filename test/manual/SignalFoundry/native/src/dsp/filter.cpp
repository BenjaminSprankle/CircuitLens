#include "sf/dsp/filter.hpp"

#include <cmath>

namespace sf::dsp {

KalmanSmoother::KalmanSmoother(double process_noise, double measurement_noise)
    : q_(process_noise > 0.0 ? process_noise : 1e-4),
      r_(measurement_noise > 0.0 ? measurement_noise : 1e-2),
      window_(32) {}

double KalmanSmoother::apply(double measurement) {
    const double clamped = sf::common::clamp_amplitude(measurement);
    const double pred_cov = error_cov_ + q_;
    const double gain = pred_cov / (pred_cov + r_);
    estimate_ = estimate_ + gain * (clamped - estimate_);
    error_cov_ = (1.0 - gain) * pred_cov;
    window_.accumulate(estimate_);
    return estimate_;
}

std::vector<double> KalmanSmoother::apply(const std::vector<double>& series) {
    std::vector<double> filtered;
    filtered.reserve(series.size());
#ifdef SF_ENABLE_AVX_EMU
    std::size_t i = 0;
    for (; i + 4 <= series.size(); i += 4) {
        filtered.push_back(apply(series[i]));
        filtered.push_back(apply(series[i + 1]));
        filtered.push_back(apply(series[i + 2]));
        filtered.push_back(apply(series[i + 3]));
    }
    for (; i < series.size(); ++i) {
        filtered.push_back(apply(series[i]));
    }
#else
    for (double val : series) {
        filtered.push_back(apply(val));
    }
#endif
    return filtered;
}

sf::common::SignalStats KalmanSmoother::summarize(const std::vector<sf::common::FrameSample>& frames) {
    double noise_sum = 0.0;
    for (const auto& frame : frames) {
        apply(frame.amplitude);
        noise_sum += std::abs(frame.noise_floor);
    }
    const double mean_amp = window_.mean();
    const double peak_amp = window_.peak();
    const double avg_noise = frames.empty() ? 1e-6 : (noise_sum / static_cast<double>(frames.size()));
    const double ratio = (std::abs(mean_amp) + 1e-6) / (avg_noise + 1e-6);
    const double snr_db = 20.0 * std::log10(ratio);
    return sf::common::SignalStats{mean_amp, peak_amp, snr_db, frames.size()};
}

double KalmanSmoother::current_estimate() const noexcept {
    return estimate_;
}

void KalmanSmoother::reset_state() noexcept {
    estimate_ = 0.0;
    error_cov_ = 1.0;
    sf::dsp::reset_state(window_);
}

}  // namespace sf::dsp
