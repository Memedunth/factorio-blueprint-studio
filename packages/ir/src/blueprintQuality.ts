export interface ActiveBlueprintEntities {
  activeMachines: number;
  inserters: number;
  splitters: number;
  beltEntities: number;
  pipeEntities: number;
}

export interface BlueprintQualityMetrics {
  area: number;
  entityCount: number;
  machineDensity: number;
  routingOverheadRatio: number;
  activeEntities: ActiveBlueprintEntities;
  buildCostIndex: number;
  upsCost: number;
  profileScore: number;
}

export interface BlueprintQualityReport {
  blocks: Record<string, BlueprintQualityMetrics>;
  factory: BlueprintQualityMetrics;
}
