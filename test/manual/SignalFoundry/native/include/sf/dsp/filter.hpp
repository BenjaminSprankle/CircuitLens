#pragma once

#include "sf/common/types.hpp"
#include "sf/dsp/buffer.hpp"

#include <vector>

namespace sf::dsp {

class KalmanSmoother {
public:
    KalmanSmoother(double process_noise, double measurement_noise);

    double apply(double measurement);
    std::vector<double> apply(const std::vector<double>& series);

    sf::common::SignalStats summarize(const std::vector<sf::common::FrameSample>& frames);
    double current_estimate() const noexcept;
    void reset_state() noexcept;

private:
    double q_;
    double r_;
    double estimate_ = 0.0;
    double error_cov_ = 1.0;
    WindowBuffer window_;
};

}  // namespace sf::dsp
