import type { BlockSpec, BuildContext, CardinalDir, PlacedEntity, PortSpec } from '@fbs/ir';
import type { WiredBlueprint } from '../codec/blueprintCodec.js';
import { getActiveFluidPorts, oppositeDirection } from '../grid/fluidGeometry.js';
import { getEntityFootprint, TileGrid } from '../grid/tileGrid.js';
import { RowFluidManifold } from './rowFluidManifold.js';
import { connectPowerRows } from './rowPower.js';
import { withBlockPorts } from './blockPorts.js';
import { placeLaneMerger } from './laneMerger.js';
import { logisticPalette } from '../logisticPalette.js';

/** Construction shared by rows with straight horizontal belts and outward-facing fluid headers. */
export class FluidRowLayout {
  readonly machine;
  readonly grid: TileGrid;
  readonly width: number;
  readonly firstMachineX: number;
  private readonly machineXs: number[] = [];
  private readonly rowPoles: PlacedEntity[] = [];
  private readonly powerConnections: Array<[number, number]> = [];
  private readonly inputs: PortSpec[] = [];
  private readonly outputs: PortSpec[] = [];
  private readonly manifold: RowFluidManifold;
  private readonly flowByItem: Map<string, PortSpec>;
  private readonly belt: string;
  private readonly undergroundBelt: string;
  private readonly poleStep: number;
  private readonly wireReach: number;
  private readonly prototype;
  private readonly recipe;
  private readonly palette;

  constructor(private readonly block: BlockSpec, private readonly ctx: BuildContext, maxRowSize: number, entrySpace = 0) {
    const { catalog, intent } = ctx;
    this.palette = logisticPalette(catalog);
    const node = block.nodes[0]!;
    this.prototype = catalog.getEntity(node.machineId);
    this.recipe = catalog.getRecipe(node.recipeId);
    this.machine = getEntityFootprint(this.prototype, 'N');
    this.grid = new TileGrid(catalog);
    this.belt = catalog.getBeltEntityId(intent.options.beltTier);
    this.undergroundBelt = catalog.getUndergroundBeltEntityId(intent.options.beltTier);
    const fluids = block.inputs.filter((port) => port.isFluid);
    this.manifold = new RowFluidManifold(fluids, [], this.palette);
    this.flowByItem = new Map(fluids.map((port) => [port.itemId, port]));
    this.firstMachineX = this.manifold.padding('left') + entrySpace;

    const pole = this.palette.pole;
    this.wireReach = Math.floor(pole.wireReach ?? 0);
    const width = this.machine.width;
    this.poleStep = this.wireReach >= 2 * width + 1 && (pole.powerSupplyRadius ?? 0) > width ? 2 : 1;
    let x = this.firstMachineX;
    for (let index = 0; index < maxRowSize; index++) {
      this.machineXs.push(x);
      x += width + Number(index % this.poleStep === 0);
    }
    this.width = x;
  }

  put(id: string, tx: number, ty: number, dir: CardinalDir): PlacedEntity {
    return this.grid.place({ prototypeId: id, tx, ty, dir });
  }

  addMachines(top: number, count: number, dir: 'N' | 'S'): number[] {
    const xs = this.machineXs.slice(0, count);
    let prior: PlacedEntity | undefined;
    for (const [index, tx] of xs.entries()) {
      const items = this.block.nodes[0]!.items;
      this.grid.place({ prototypeId: this.prototype.id, tx, ty: top, dir, recipeId: this.recipe.id, ...(items && { items }) });
      if (index % this.poleStep !== 0) continue;
      const pole = this.put(this.palette.pole.id, tx + this.machine.width, top + Math.floor(this.machine.height / 2), 'N');
      if (prior) this.powerConnections.push([prior.id, pole.id]);
      else this.rowPoles.push(pole);
      prior = pole;
    }
    return xs;
  }

  inputBelt(port: PortSpec, y: number, lastX: number, ratePerSec: number): void {
    this.manifold.crossBelt('left', y, this.width, (tx, ty, dir, undergroundType) =>
      this.grid.place({ prototypeId: this.undergroundBelt, tx, ty, dir, undergroundType }));
    this.inputs.push({ ...port, id: `${port.id}-${y}`, side: 'left', offsetTile: y, ratePerSec, laneCount: 1 });
    for (let tx = this.manifold.padding('left'); tx <= lastX; tx++) this.put(this.belt, tx, y, 'E');
  }

  mixedInputBelt(a: PortSpec, b: PortSpec, y: number, lastX: number, fraction: number): void {
    for (const [port, dy] of [[a, -1], [b, 1]] as const) {
      this.manifold.crossBelt('left', y + dy, this.width, (tx, ty, dir, undergroundType) =>
        this.grid.place({ prototypeId: this.undergroundBelt, tx, ty, dir, undergroundType }));
      this.inputs.push({ ...port, id: `${port.id}-${y + dy}`, side: 'left', offsetTile: y + dy,
        ratePerSec: port.ratePerSec * fraction, laneCount: 1 });
    }
    const start = placeLaneMerger(this.put.bind(this), this.belt, this.manifold.padding('left'), y);
    for (let tx = start; tx <= lastX; tx++) this.put(this.belt, tx, y, 'E');
  }

  outputBelt(port: PortSpec, y: number, firstX: number, ratePerSec: number): void {
    this.outputs.push({ ...port, id: `${port.id}-${y}`, side: 'right', offsetTile: y, ratePerSec, laneCount: 1 });
    for (let tx = firstX; tx < this.width; tx++) this.put(this.belt, tx, y, 'E');
  }

  fluidHeaders(top: number, xs: readonly number[], dir: 'N' | 'S'): void {
    const step = dir === 'N' ? -1 : 1;
    const edge = dir === 'N' ? top : top + this.machine.height - 1;
    for (const [index, port] of getActiveFluidPorts(this.prototype, this.recipe, dir).entries()) {
      const depth = 2 * (index + 1);
      const header = edge + step * depth;
      this.manifold.tap(this.flowByItem.get(port.itemId)!, header, xs.length, Math.min(top, header), Math.max(top + this.machine.height, header + 1));
      for (let x = this.manifold.padding('left'); x <= xs.at(-1)! + port.dx; x++) this.put(this.palette.pipe.id, x, header, 'N');
      for (const x of xs) {
        const tx = x + port.dx;
        const mouth = top + port.dy + step;
        if (depth === 2) {
          this.put(this.palette.pipe.id, tx, mouth, 'N');
        } else {
          this.put(this.palette.pipeToGround.id, tx, mouth, oppositeDirection[dir]);
          this.put(this.palette.pipeToGround.id, tx, header - step, dir);
        }
      }
    }
  }

  finish(height: number): WiredBlueprint {
    const geometry = { width: this.width, height, inputs: this.inputs, outputs: this.outputs };
    this.manifold.finish(geometry, (id, x, y, dir) => this.put(id, x, y, dir), undefined, this.ctx.catalog.fluidSegmentLimit);
    connectPowerRows(this.grid, this.rowPoles, this.wireReach, this.powerConnections);
    return withBlockPorts({
      id: this.block.id, label: this.block.label, ...geometry,
      entities: [...this.grid.getEntities()], powerConnections: this.powerConnections
    }, this.ctx.catalog);
  }
}
