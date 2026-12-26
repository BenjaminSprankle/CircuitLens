#!/usr/bin/env python3
"""
Language-neutral data-flow graph model and context-sensitive trace engine.

Kept separate from language-specific extractors (such as Python AST extraction)
so future language adapters can target the same compact graph schema.
"""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass
from typing import Any


DEFAULT_MAX_DEPTH = 64
DEFAULT_MAX_NODES = 150
MAX_GRAPH_NODES = 12000
MAX_GRAPH_EDGES = 24000


def _clip(text: str, limit: int = 72) -> str:
    cleaned = " ".join((text or "").split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 3] + "..."


@dataclass
class DataFlowNode:
    """Language-neutral value/definition/boundary node in static data flow."""

    id: str
    file: str
    scope: str
    scope_id: str
    symbol: str
    line: int
    end_line: int
    kind: str
    certainty: str
    evidence: str
    class_type: str = ""
    boundary_kind: str = ""

    def to_dict(self) -> dict[str, Any]:
        obj: dict[str, Any] = {
            "id": self.id,
            "file": self.file,
            "scope": self.scope,
            "scopeId": self.scope_id,
            "symbol": self.symbol,
            "line": self.line,
            "kind": self.kind,
            "certainty": self.certainty,
            "evidence": self.evidence,
        }
        if self.end_line and self.end_line != self.line:
            obj["endLine"] = self.end_line
        if self.class_type:
            obj["classType"] = self.class_type
        if self.boundary_kind:
            obj["boundaryKind"] = self.boundary_kind
        return obj


@dataclass
class DataFlowEdge:
    """Language-neutral directed flow relation between two DataFlowNodes."""

    id: str
    source: str
    target: str
    file: str
    line: int
    relation: str
    certainty: str
    evidence: str
    call_site_id: str = ""
    param_name: str = ""

    def to_dict(self) -> dict[str, Any]:
        obj: dict[str, Any] = {
            "id": self.id,
            "source": self.source,
            "target": self.target,
            "file": self.file,
            "line": self.line,
            "relation": self.relation,
            "certainty": self.certainty,
            "evidence": self.evidence,
        }
        if self.call_site_id:
            obj["callSiteId"] = self.call_site_id
        if self.param_name:
            obj["paramName"] = self.param_name
        return obj


class DataFlowGraph:
    """Container for language-neutral data-flow nodes, edges, and safe traces."""

    def __init__(self, max_nodes: int = MAX_GRAPH_NODES, max_edges: int = MAX_GRAPH_EDGES) -> None:
        self.nodes: dict[str, DataFlowNode] = {}
        self.edges: list[DataFlowEdge] = []
        self._edge_keys: set[tuple[str, str, str, int, str]] = set()
        self._pair_keys: set[tuple[str, str]] = set()
        self._node_seq = 0
        self._edge_seq = 0
        self._call_site_seq = 0
        self.max_nodes = max_nodes
        self.max_edges = max_edges
        self.truncated = False
        self.truncation_reason = ""

    def has_edge_between(self, source: str, target: str) -> bool:
        return (source, target) in self._pair_keys

    def next_call_site_id(self) -> str:
        self._call_site_seq += 1
        return f"c{self._call_site_seq}"

    def make_node_id(self, file: str, scope: str, symbol: str) -> str:
        self._node_seq += 1
        return f"n{self._node_seq}"

    def add_node(
        self,
        *,
        file: str,
        scope: str,
        scope_id: str,
        symbol: str,
        line: int,
        kind: str,
        certainty: str = "direct",
        evidence: str = "",
        end_line: int | None = None,
        class_type: str = "",
        boundary_kind: str = "",
        node_id: str | None = None,
    ) -> str:
        if node_id is None and len(self.nodes) >= self.max_nodes:
            if not self.truncated:
                self.truncated = True
                self.truncation_reason = f"Data-flow node limit ({self.max_nodes}) reached; remaining values omitted to keep memory bounded."
            return ""
        nid = node_id or self.make_node_id(file, scope, symbol)
        if nid not in self.nodes:
            if len(self.nodes) >= self.max_nodes:
                if not self.truncated:
                    self.truncated = True
                    self.truncation_reason = f"Data-flow node limit ({self.max_nodes}) reached; remaining values omitted to keep memory bounded."
                return ""
            self.nodes[nid] = DataFlowNode(
                id=nid,
                file=file,
                scope=scope,
                scope_id=scope_id,
                symbol=symbol,
                line=max(1, int(line or 1)),
                end_line=max(1, int(end_line or line or 1)),
                kind=kind,
                certainty=certainty,
                evidence=_clip(evidence),
                class_type=class_type,
                boundary_kind=boundary_kind,
            )
        return nid

    def add_edge(
        self,
        *,
        source: str,
        target: str,
        file: str,
        line: int,
        relation: str,
        certainty: str = "direct",
        evidence: str = "",
        call_site_id: str = "",
        param_name: str = "",
    ) -> str | None:
        if not source or not target:
            return None
        if source == target and relation not in ("arg_pass", "return_to"):
            return None
        if source not in self.nodes or target not in self.nodes:
            return None
        if len(self.edges) >= self.max_edges:
            if not self.truncated:
                self.truncated = True
                self.truncation_reason = f"Data-flow edge limit ({self.max_edges}) reached; remaining links omitted to keep memory bounded."
            return None
        dedupe_key = (source, target, relation, int(line or 1), call_site_id)
        if dedupe_key in self._edge_keys:
            return None
        self._edge_keys.add(dedupe_key)
        self._pair_keys.add((source, target))
        self._edge_seq += 1
        eid = f"e{self._edge_seq}"
        self.edges.append(
            DataFlowEdge(
                id=eid,
                source=source,
                target=target,
                file=file,
                line=max(1, int(line or 1)),
                relation=relation,
                certainty=certainty,
                evidence=_clip(evidence),
                call_site_id=call_site_id,
                param_name=param_name,
            )
        )
        return eid

    def trace_value(
        self,
        start_node_id: str,
        direction: str = "both",
        max_depth: int = DEFAULT_MAX_DEPTH,
        max_nodes: int = DEFAULT_MAX_NODES,
    ) -> dict[str, Any]:
        """
        Perform context-sensitive backward and/or forward trace from start_node_id.
        Matches arg_pass and return_to edges by call_site_id to avoid cross-talk
        between distinct call sites sharing a callee, and caps recursion/depth.
        """
        start_node = self.nodes.get(start_node_id)
        if start_node is None:
            return {
                "startNode": None,
                "backward": [],
                "forward": [],
                "truncated": False,
                "recursionDetected": False,
                "warnings": ["Start value node not found."],
            }

        out_map: dict[str, list[DataFlowEdge]] = defaultdict(list)
        in_map: dict[str, list[DataFlowEdge]] = defaultdict(list)
        for edge in self.edges:
            out_map[edge.source].append(edge)
            in_map[edge.target].append(edge)

        def traverse(mode: str) -> dict[str, Any]:
            steps: list[dict[str, Any]] = []
            visited: set[tuple[str, tuple[str, ...]]] = set()
            queue: deque[tuple[str, tuple[str, ...], int]] = deque([(start_node_id, (), 0)])
            visited.add((start_node_id, ()))
            truncated = False
            truncation_reason = ""
            recursion_detected = False

            while queue:
                curr_id, stack, depth = queue.popleft()
                if depth >= max_depth:
                    truncated = True
                    truncation_reason = f"Depth limit ({max_depth}) reached."
                    continue

                adj = out_map.get(curr_id, []) if mode == "forward" else in_map.get(curr_id, [])
                for edge in adj:
                    next_id = edge.target if mode == "forward" else edge.source
                    next_stack = stack

                    if mode == "forward":
                        if edge.relation == "arg_pass" and edge.call_site_id:
                            if edge.call_site_id in stack:
                                recursion_detected = True
                                continue
                            next_stack = stack + (edge.call_site_id,)
                        elif edge.relation == "return_to" and edge.call_site_id:
                            if stack:
                                if stack[-1] != edge.call_site_id:
                                    continue
                                next_stack = stack[:-1]
                    else:
                        if edge.relation == "return_to" and edge.call_site_id:
                            if edge.call_site_id in stack:
                                recursion_detected = True
                                continue
                            next_stack = stack + (edge.call_site_id,)
                        elif edge.relation == "arg_pass" and edge.call_site_id:
                            if stack:
                                if stack[-1] != edge.call_site_id:
                                    continue
                                next_stack = stack[:-1]

                    stack_key = next_stack[-4:]
                    visit_key = (next_id, stack_key)
                    if visit_key in visited:
                        if edge.relation in ("arg_pass", "return_to") and len(next_stack) > len(stack):
                            recursion_detected = True
                        continue

                    if len(steps) >= max_nodes:
                        truncated = True
                        truncation_reason = f"Step limit ({max_nodes}) reached."
                        break

                    visited.add(visit_key)
                    node = self.nodes[next_id]
                    steps.append({
                        "node": node.to_dict(),
                        "fromNodeId": curr_id,
                        "edge": edge.to_dict(),
                        "depth": depth + 1,
                    })
                    queue.append((next_id, next_stack, depth + 1))

                if truncated and len(steps) >= max_nodes:
                    break

            return {
                "steps": steps,
                "truncated": truncated,
                "truncationReason": truncation_reason,
                "recursionDetected": recursion_detected,
            }

        back = traverse("backward") if direction in ("backward", "both") else {"steps": [], "truncated": False, "truncationReason": "", "recursionDetected": False}
        fwd = traverse("forward") if direction in ("forward", "both") else {"steps": [], "truncated": False, "truncationReason": "", "recursionDetected": False}

        return {
            "startNode": start_node.to_dict(),
            "backward": back["steps"],
            "forward": fwd["steps"],
            "truncated": bool(back["truncated"] or fwd["truncated"]),
            "truncationReason": back["truncationReason"] or fwd["truncationReason"],
            "recursionDetected": bool(back["recursionDetected"] or fwd["recursionDetected"]),
        }

    def to_dict(self) -> dict[str, Any]:
        nodes_list = [n.to_dict() for n in self.nodes.values()]
        edges_list = [e.to_dict() for e in self.edges]
        boundary_count = sum(1 for n in self.nodes.values() if n.kind == "unknown_boundary")
        branch_merge_count = sum(1 for n in self.nodes.values() if n.kind == "branch_merge")
        result: dict[str, Any] = {
            "schemaVersion": "1.1.0",
            "limits": {
                "maxTraversalDepth": DEFAULT_MAX_DEPTH,
                "maxTraceNodes": DEFAULT_MAX_NODES,
                "maxGraphNodes": self.max_nodes,
                "maxGraphEdges": self.max_edges,
            },
            "truncated": self.truncated,
            "stats": {
                "nodeCount": len(nodes_list),
                "edgeCount": len(edges_list),
                "boundaryCount": boundary_count,
                "branchMergeCount": branch_merge_count,
            },
            "nodes": nodes_list,
            "edges": edges_list,
        }
        if self.truncation_reason:
            result["truncationReason"] = self.truncation_reason
        return result
