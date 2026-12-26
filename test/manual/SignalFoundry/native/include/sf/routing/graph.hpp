#pragma once

#include "sf/common/types.hpp"
#include "sf/core/buffer.hpp"

#include <vector>

namespace sf::routing {

class IRouteCostModel {
public:
    virtual ~IRouteCostModel() = default;
    virtual double edge_cost(const sf::common::RouteEdge& edge) const = 0;
};

class LatencyCostModel final : public IRouteCostModel {
public:
    explicit LatencyCostModel(double congestion_penalty);
    double edge_cost(const sf::common::RouteEdge& edge) const override;

private:
    double congestion_penalty_;
};

class TopologyGraph {
public:
    explicit TopologyGraph(int node_count);

    void add_edge(const sf::common::RouteEdge& edge);
    double solve_min_cost(int src, int dst, const IRouteCostModel& model, int max_depth = 16) const;
    std::size_t edge_count() const noexcept;

private:
    double dfs_cost(int current,
                    int target,
                    const IRouteCostModel& model,
                    std::vector<bool>& visited,
                    int depth,
                    int max_depth) const;

    int node_count_;
    std::vector<std::vector<sf::common::RouteEdge>> adj_;
    sf::core::RingBuffer trace_ring_;
};

}  // namespace sf::routing
