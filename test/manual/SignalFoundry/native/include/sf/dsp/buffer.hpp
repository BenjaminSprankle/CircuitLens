#pragma once

#include "sf/common/types.hpp"

#include <cstddef>
#include <vector>

namespace sf::dsp {

class WindowBuffer {
public:
    explicit WindowBuffer(std::size_t window_len);

    void accumulate(double sample);
    void accumulate(const double* samples, std::size_t count);

    double mean() const noexcept;
    double peak() const noexcept;
    std::size_t count() const noexcept;
    void reset_state() noexcept;

private:
    std::vector<double> values_;
    std::size_t cursor_ = 0;
    std::size_t filled_ = 0;
};

void reset_state(WindowBuffer& buffer) noexcept;

}  // namespace sf::dsp
