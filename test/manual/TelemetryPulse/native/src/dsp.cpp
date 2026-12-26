#include "../include/pulse/dsp.hpp"
#include <cmath>

extern double external_calibration_probe(double x);

namespace pulse::dsp {

double scale_bias(double value, int factor) {
    return value * static_cast<double>(factor);
}

double scale_bias(double value, double factor) {
    return value * factor;
}

double accumulate_samples(const std::vector<double>& samples) {
    double acc = 0.0;
    for (double s : samples) {
        acc += scale_bias(s, 1.0);
    }
    return acc;
}

double compute_rms(const std::vector<double>& samples) {
    if (samples.empty()) return 0.0;
    double sq = 0.0;
    for (double s : samples) {
        sq += s * s;
    }
    double avg = sq / static_cast<double>(samples.size());
    return external_calibration_probe(std::sqrt(avg));
}

} // namespace pulse::dsp
