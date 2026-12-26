#include "sf/routing/graph.hpp"

#include <algorithm>
#include <limits>

namespace sf::routing {

LatencyCostModel::LatencyCostModel(double congestion_penalty)
    : congestion_penalty_(congestion_penalty) {}

double LatencyCostModel::edge_cost(const sf::common::RouteEdge& edge) const {
    const double cap = std::max(edge.capacity_mbps, 1.0);
    return edge.latency_ms + (congestion_penalty_ / cap);
}

TopologyGraph::TopologyGraph(int node_count)
    : node_count_(std::max(node_count, 1)),
      adj_(static_cast<std::size_t>(std::max(node_count, 1))),
      trace_ring_(64) {}

void TopologyGraph::add_edge(const sf::common::RouteEdge& edge) {
    if (edge.from_node < 0 || edge.from_node >= node_count_ ||
        edge.to_node < 0 || edge.to_node >= node_count_) {
        return;
    }
    adj_[static_cast<std::size_t>(edge.from_node)].push_back(edge);
}

std::size_t TopologyGraph::edge_count() const noexcept {
    std::size_t total = 0;
    for (const auto& list : adj_) {
        total += list.size();
    }
    return total;
}

double TopologyGraph::dfs_cost(int current,
                               int target,
                               const IRouteCostModel& model,
                               std::vector<bool>& visited,
                               int depth,
                               int max_depth) const {
    if (current == target) {
        return 0.0;
    }
    if (depth >= max_depth) {
        return std::numeric_limits<double>::infinity();
    }
    visited[static_cast<std::size_t>(current)] = true;
    double best = std::numeric_limits<double>::infinity();
    for (const auto& edge : adj_[static_cast<std::size_t>(current)]) {
        if (!visited[static_cast<std::size_t>(edge.to_node)]) {
            const double sub = dfs_cost(edge.to_node, target, model, visited, depth + 1, max_depth);
            if (sub < std::numeric_limits<double>::infinity()) {
                best = std::min(best, model.edge_cost(edge) + sub);
            }
        }
    }
    visited[static_cast<std::size_t>(current)] = false;
    return best;
}

double TopologyGraph::solve_min_cost(int src, int dst, const IRouteCostModel& model, int max_depth) const {
    if (src < 0 || src >= node_count_ || dst < 0 || dst >= node_count_) {
        return -1.0;
    }
    std::vector<bool> visited(static_cast<std::size_t>(node_count_), false);
    const double cost = dfs_cost(src, dst, model, visited, 0, max_depth);
    if (cost == std::numeric_limits<double>::infinity()) {
        return -1.0;
    }
    return cost;
}

}  // namespace sf::routing
