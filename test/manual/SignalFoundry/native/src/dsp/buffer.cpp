#include "sf/dsp/buffer.hpp"

#include <algorithm>
#include <cmath>

namespace sf::dsp {

WindowBuffer::WindowBuffer(std::size_t window_len)
    : values_(std::max<std::size_t>(window_len, 1), 0.0) {}

void WindowBuffer::accumulate(double sample) {
    values_[cursor_] = sample;
    cursor_ = (cursor_ + 1) % values_.size();
    if (filled_ < values_.size()) {
        ++filled_;
    }
}

void WindowBuffer::accumulate(const double* samples, std::size_t count) {
    if (!samples) {
        return;
    }
    for (std::size_t i = 0; i < count; ++i) {
        accumulate(samples[i]);
    }
}

double WindowBuffer::mean() const noexcept {
    if (filled_ == 0) {
        return 0.0;
    }
    double sum = 0.0;
    for (std::size_t i = 0; i < filled_; ++i) {
        sum += values_[i];
    }
    return sum / static_cast<double>(filled_);
}

double WindowBuffer::peak() const noexcept {
    double best = 0.0;
    for (std::size_t i = 0; i < filled_; ++i) {
        const double mag = std::abs(values_[i]);
        if (mag > best) {
            best = mag;
        }
    }
    return best;
}

std::size_t WindowBuffer::count() const noexcept {
    return filled_;
}

void WindowBuffer::reset_state() noexcept {
    std::fill(values_.begin(), values_.end(), 0.0);
    cursor_ = 0;
    filled_ = 0;
}

void reset_state(WindowBuffer& buffer) noexcept {
    buffer.reset_state();
}

}  // namespace sf::dsp
