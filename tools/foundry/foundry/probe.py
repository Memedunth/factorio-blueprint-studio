"""Probe block data that the oracle returns (`oracle/src/engine.ts`, `probeSummary`)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class Arm:
    id: str
    reach: int
    belt_rate: float
    direct_rate: float


@dataclass
class Probe:
    raw: dict[str, Any]

    @property
    def class_id(self) -> str:
        return self.raw["classId"]

    @property
    def facts(self) -> dict[str, Any]:
        return self.raw["facts"]

    @property
    def machine_size(self) -> tuple[int, int]:
        machine = self.facts["machine"]
        return machine["width"], machine["height"]

    @property
    def beacon_size(self) -> tuple[int, int] | None:
        beacon = self.facts.get("beacon")
        return (beacon["width"], beacon["height"]) if beacon else None

    @property
    def arms(self) -> list[Arm]:
        return [Arm(a["id"], a["reach"], a["beltItemsPerSecond"], a["directItemsPerSecond"]) for a in self.facts["arms"]]

    @property
    def solid_inputs(self) -> int:
        return self.raw["solidInputs"]

    @property
    def fluid_inputs(self) -> int:
        return self.raw["fluidInputs"]

    @property
    def beacons_per_machine(self) -> int:
        return self.raw["beaconsPerMachine"]

    @property
    def throughput(self) -> float:
        return self.facts["belt"]["throughput"]

    @property
    def lane_capacity(self) -> float:
        return self.throughput / 2

    @property
    def machine_counts(self) -> list[int]:
        return [r["machines"] for r in self.raw["rates"]]

    def rates(self, machines: int) -> tuple[list[float], float]:
        for r in self.raw["rates"]:
            if r["machines"] == machines:
                return list(r["inputs"]), r["output"]
        raise KeyError(machines)

    def busy_rate(self, arm: Arm) -> float:
        """The engine's `busyLaneTransferRate` from the cell catalog facts."""
        model = self.facts["model"]
        return min(arm.belt_rate, max(model["busyLaneSwingRate"], model["busyLaneArmShare"] * arm.direct_rate))

    @property
    def model_constants(self) -> dict[str, float]:
        return self.facts["model"]

    @property
    def fluid_ports(self) -> dict[str, list[dict[str, Any]]] | None:
        fluid = self.facts.get("fluid")
        return fluid["ports"] if fluid else None
