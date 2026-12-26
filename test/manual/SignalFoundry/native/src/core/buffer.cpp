#include "sf/core/buffer.hpp"

#include <algorithm>

namespace sf::core {

RingBuffer::RingBuffer(std::size_t capacity)
    : storage_(std::max<std::size_t>(capacity, 1)) {}

void RingBuffer::push(const sf::common::FrameSample& sample) {
    storage_[head_] = sample;
    head_ = (head_ + 1) % storage_.size();
    if (count_ < storage_.size()) {
        ++count_;
    }
}

void RingBuffer::push(const std::vector<sf::common::FrameSample>& batch) {
    for (const auto& item : batch) {
        push(item);
    }
}

std::size_t RingBuffer::size() const noexcept {
    return count_;
}

std::size_t RingBuffer::capacity() const noexcept {
    return storage_.size();
}

std::vector<sf::common::FrameSample> RingBuffer::snapshot() const {
    std::vector<sf::common::FrameSample> out;
    out.reserve(count_);
    const std::size_t cap = storage_.size();
    const std::size_t start = (count_ < cap) ? 0 : head_;
    for (std::size_t i = 0; i < count_; ++i) {
        out.push_back(storage_[(start + i) % cap]);
    }
    return out;
}

void RingBuffer::reset_state() noexcept {
    head_ = 0;
    count_ = 0;
}

void reset_state(RingBuffer& buffer) noexcept {
    buffer.reset_state();
}

}  // namespace sf::core
