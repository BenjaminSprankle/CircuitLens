#pragma once

#include "sf/common/types.hpp"

#include <cstddef>
#include <vector>

namespace sf::core {

class RingBuffer {
public:
    explicit RingBuffer(std::size_t capacity);

    void push(const sf::common::FrameSample& sample);
    void push(const std::vector<sf::common::FrameSample>& batch);

    std::size_t size() const noexcept;
    std::size_t capacity() const noexcept;
    std::vector<sf::common::FrameSample> snapshot() const;
    void reset_state() noexcept;

private:
    std::vector<sf::common::FrameSample> storage_;
    std::size_t head_ = 0;
    std::size_t count_ = 0;
};

void reset_state(RingBuffer& buffer) noexcept;

}  // namespace sf::core
