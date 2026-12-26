#pragma once
#include <vector>

namespace pulse::dsp {

double accumulate_samples(const std::vector<double>& samples);
double compute_rms(const std::vector<double>& samples);
double scale_bias(double value, int factor);
double scale_bias(double value, double factor);

} // namespace pulse::dsp
