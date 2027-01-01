import { anchorBase } from '@fbs/engine';
import { MapSurface } from '@fbs/mapgen';
import type { MapGenData } from '@fbs/mapgen';
import rules20 from '@fbs/mapgen/data/2.0.json?url';
import rules21 from '@fbs/mapgen/data/2.1.json?url';
import { fieldAt, groundIn, mapResources, nearestShore, oreAt, oresIn, paintTile, patchesIn, sampleTile, terrainBits, wellsIn } from './mapPainter';
import { mapTileSize } from './mapProtocol';
import type { MapJob, MapJobResult, MapWorkerRequest, MapWorkerResponse } from './mapProtocol';
import type { MapGame } from './mapRoute';
import { mapControls, mapGenOptions } from './mapSettings';

const scope = self as unknown as {
  postMessage(message: MapWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<MapWorkerRequest>) => void) | null;
};

const urls: Readonly<Record<MapGame, string>> = { '2.0': rules20, '2.1': rules21 };
const loaded = new Map<MapGame, Promise<MapGenData>>();

function loadRules(game: MapGame): Promise<MapGenData> {
  let data = loaded.get(game);
  if (!data) {
    data = fetch(urls[game]).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<MapGenData>;
    });
    data.catch(() => loaded.delete(game));
    loaded.set(game, data);
  }
  return data;
}

let generation = 0;
let surface: Promise<MapSurface> | undefined;

async function run(map: MapSurface, job: MapJob): Promise<{ result: MapJobResult; transfer: Transferable[] }> {
  switch (job.type) {
    case 'tile': {
      const grid = sampleTile(map, job.level, job.cx, job.cy);
      const image = await createImageBitmap(new ImageData(paintTile(map, grid), mapTileSize, mapTileSize));
      if (job.level) return { result: { type: 'tile', image }, transfer: [image] };
      const bits = terrainBits(map, grid);
      return { result: { type: 'tile', image, bits, wells: wellsIn(map, job.cx, job.cy) }, transfer: [image, bits.buffer] };
    }
    case 'patches':
      return { result: { type: 'patches', patches: patchesIn(map, job.x0, job.y0, job.x1, job.y1) }, transfer: [] };
    case 'field':
      return { result: { type: 'field', patch: fieldAt(map, job.x, job.y) }, transfer: [] };
    case 'ore': {
      const field = oreAt(map, job.x, job.y);
      return { result: { type: 'ore', field }, transfer: field ? [field.bits.buffer, field.ore.buffer, field.foreign.buffer] : [] };
    }
    case 'ground': {
      const bits = groundIn(map, job);
      return { result: { type: 'ground', bits }, transfer: [bits.buffer] };
    }
    case 'anchor':
      return { result: { type: 'anchor', anchor: anchorBase(job.base, job.map) }, transfer: [] };
    case 'ores':
      return { result: { type: 'ores', ores: oresIn(map, job.areas) }, transfer: [] };
    case 'shore':
      return { result: { type: 'shore', at: nearestShore(map, job.x, job.y) }, transfer: [] };
  }
}

scope.onmessage = ({ data: request }) => {
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  if (request.type === 'open') {
    const { settings } = request;
    generation = request.generation;
    const mine = generation;
    surface = loadRules(settings.game).then((data) => {
      const map = new MapSurface(data, mapGenOptions(data, settings));
      scope.postMessage({ type: 'opened', generation: mine, info: {
        resources: mapResources(map), presets: Object.keys(data.presets ?? {}), controls: mapControls(data, settings), startingArea: map.startingAreaRadius / 150
      } });
      return map;
    });
    surface.catch((error: unknown) => scope.postMessage({ type: 'failed', generation: mine, message: message(error) }));
    return;
  }
  const { generation: of, id, job } = request;
  if (of !== generation) return;
  void surface?.then((map) => run(map, job)).then(
    ({ result, transfer }) => scope.postMessage({ type: 'done', generation: of, id, result }, transfer),
    (error: unknown) => scope.postMessage({ type: 'failed', generation: of, id, message: message(error) })
  );
};
