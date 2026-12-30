import type { BlockSpec, BuildContext, ExportArtifact, FactoryPlanIR, IInterBlockAssembler, SpatialBlueprintIR } from '@fbs/ir';
import { BlueprintCodec } from '../codec/blueprintCodec.js';
import { applySnapToGrid } from './snapToGrid.js';

export class BlueprintBookAssembler implements IInterBlockAssembler {
  readonly id = 'blueprint-book';

  constructor(private readonly codec = new BlueprintCodec()) {}

  assemble(
    builtBlocks: Array<{ spec: BlockSpec; spatial: SpatialBlueprintIR }>,
    _plan: FactoryPlanIR,
    { catalog, intent }: BuildContext
  ): ExportArtifact {
    const blocks = builtBlocks.map(({ spec, spatial }) => {
      const snapped = applySnapToGrid(spatial, intent.options.snapToGrid);
      return {
        blockId: spec.id,
        label: snapped.label,
        spatial: snapped,
        blueprintString: this.codec.encode(snapped, catalog)
      };
    });
    return {
      mode: 'blueprint-book',
      blocks,
      blueprintString: this.codec.encodeBook(
        blocks.length === 1 ? blocks[0]!.label : 'Factory',
        blocks.map(({ spatial }) => spatial),
        catalog
      )
    };
  }
}
