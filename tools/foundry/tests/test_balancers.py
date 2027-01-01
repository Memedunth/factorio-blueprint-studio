import json
from dataclasses import replace

import numpy as np
import pytest

from foundry.balancer_layout import (
    WEST, LayoutModel, closed_sides_hold, graph_of, solve, transposed, trimmed, turned, whole, window_of, with_first_sides, with_window,
)
from foundry.balancer_search import Clock, opened, shrink, smallest_box, staged_layout, tidied
from foundry.balancers import DESIGNS, design_from, slowest_reach
from foundry.splitter_graph import SplitterGraph, guarantees, shares
from foundry.splitter_search import find_graphs, fingerprint, has_wide_cuts, joined, keeps, without

FOUR = joined(4, 4, 4, [1, 2], [0, 1, 2, 3], [0, 1, 2, 3], False)
FOUR_ANY = joined(4, 4, 4, [1, 2, 1], [0, 1, 2, 3], [0, 1, 2, 3], False)
# One input, three outputs: the fourth belt goes back to the first splitter.
THREE = SplitterGraph(1, 3, 3, ((-1, 0), (2, 0), (0, 1), (0, 2), (1, -1), (1, -2), (2, -3)))
REACH = slowest_reach()


def test_shares_follow_from_the_graph():
    assert np.allclose(shares(FOUR), 1 / 4)
    assert np.allclose(shares(THREE), 1 / 3)
    lone = SplitterGraph(1, 3, 2, ((-1, 0), (0, 1), (0, -1), (1, -2), (1, -3)))
    assert np.allclose(shares(lone), [[1 / 2, 1 / 4, 1 / 4]])


def test_back_pressure_separates_the_promises():
    assert guarantees(FOUR).open_throughput and not guarantees(FOUR).any_throughput
    assert guarantees(FOUR).worst_any == pytest.approx(0.5)
    assert guarantees(FOUR_ANY).any_throughput
    # The return competes with the input at the first splitter, unless the input goes first.
    assert not guarantees(THREE).any_throughput
    assert guarantees(SplitterGraph(1, 3, 3, THREE.edges, ((0, 0),))).any_throughput


def test_cuts_refuse_what_the_belts_cannot_carry():
    assert has_wide_cuts(FOUR_ANY) and not has_wide_cuts(FOUR)
    smaller = without(FOUR_ANY, 5, False)
    assert smaller.splitters == 5 and keeps(smaller, True) is None


def test_annealing_finds_the_small_graphs():
    found = find_graphs(4, 4, 4, any_throughput=False, seconds=5, wanted=1, steps=300)
    assert fingerprint(found[0].graph) == fingerprint(FOUR)


def test_smallest_box_is_proved_box_by_box():
    layout, bound = smallest_box(THREE, REACH, Clock(float("inf")), 60, 100, 1)
    assert (layout.width, layout.height, bound.area) == (4, 4, 16)
    assert bound.closed > 0
    assert fingerprint(graph_of(layout)) == fingerprint(THREE)


def test_empty_columns_at_the_sides_go():
    layout, _ = smallest_box(THREE, REACH, Clock(float("inf")), 60, 100, 1)
    moved = lambda tiles: tuple((x + 1, y) for x, y in tiles)
    wide = replace(
        layout, width=layout.width + 2, inputs=moved(layout.inputs), outputs=moved(layout.outputs),
        entities=tuple((kind, x + 1, *rest) for kind, x, *rest in layout.entities),
    )
    assert trimmed(wide) == layout


def test_a_layout_runs_backwards_and_in_windows():
    _, found = solve(LayoutModel(FOUR_ANY, 4, 9, REACH), seconds=60)
    layout = whole(found, 4, 9)
    assert fingerprint(graph_of(layout)) == fingerprint(FOUR_ANY)
    back = turned(layout)
    assert back and closed_sides_hold(back, layout)
    assert fingerprint(graph_of(back)) == fingerprint(FOUR_ANY.reversed())
    window = window_of(layout, 2, 5, 5)
    if window:
        _, inner = solve(LayoutModel(FOUR_ANY, 4, 5, REACH, window), seconds=60)
        assert fingerprint(graph_of(with_window(layout, 2, 5, inner, 5))) == fingerprint(FOUR_ANY)


def test_a_graph_with_loops_is_laid_in_stages_and_shrinks():
    graph = joined(3, 3, 4, [1, 2], [0, 1, 2, 3], [0, 1, 2, -1], False)
    way = opened(graph, 1)
    assert len(way.returns) == 1 and way.graph.inputs == 4
    layout = staged_layout(graph, REACH, Clock(float("inf")), 1)
    assert fingerprint(graph_of(layout)) == fingerprint(graph)
    side = transposed(layout)
    assert side.heading == WEST and transposed(side) == layout
    smaller = shrink(layout, graph, REACH, Clock(float("inf")), 1, lambda text: None, least=2)
    assert smaller.area < layout.area
    smaller = tidied(smaller, graph, REACH, Clock(float("inf")), 1)
    assert fingerprint(graph_of(smaller)) == fingerprint(graph)
    back = turned(smaller)
    assert back is None or fingerprint(graph_of(back)) == fingerprint(graph.reversed())


def test_published_designs_keep_their_promises():
    """A sample of the port sets of every design; `tests/invariants/balancer-proofs.test.ts` goes through all of them."""
    for record in json.loads(DESIGNS.read_text(encoding="utf-8")):
        design = design_from(record)
        promise = guarantees(design.graph, 256)
        assert promise.balanced and promise.full_throughput, record["id"]
        assert not record["throughputUnlimited"] or promise.any_throughput, record["id"]
        assert not record["evenInputs"] or promise.even_draw, record["id"]
        assert promise.stops_input == record.get("stopsInput", False), record["id"]
        assert design.graph.splitters == record["found"]["splitters"]
        assert design.bound.area <= design.layout.area
        # Another run can go on from the published file alone.
        entities = [list(entity) for entity in with_first_sides(design.layout, design.graph).entities]
        assert entities == record["entities"], record["id"]
