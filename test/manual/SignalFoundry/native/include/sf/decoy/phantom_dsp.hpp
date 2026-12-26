#pragma once

// Negative control header: never included by compiled translation units.
namespace sf::decoy {

class SignalPipeline {
public:
    explicit SignalPipeline(double threshold);
    double solve_min_cost(int src, int dst) const;
    void reset_state() noexcept;

private:
    double threshold_;
};

}  // namespace sf::decoy
