import { BlueprintCodec } from '@fbs/engine';
import type { IGameDataCatalog, SpatialBlueprintIR } from '@fbs/ir';

/** The string of one blueprint of a book. */
export const partString = (part: SpatialBlueprintIR, catalog: IGameDataCatalog): string => new BlueprintCodec().encode(part, catalog);
