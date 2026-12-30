import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DatasetCatalog } from '@fbs/data';
import { BlueprintCodec, createRobotFactoryValidation, renderGridToAscii } from '@fbs/engine';
import type { WiredBlueprint } from '@fbs/engine';
import type { PlacedEntity } from '@fbs/ir';
import { ejectionTile } from '../../packages/engine/src/grid/ejection.js';
import { buildRobotPlanetCase, robotPlanetCases } from '../../tools/ingame-verify/src/robotPlanetCases.js';
import { spaceAgeCatalog } from '../../tools/ingame-verify/src/spaceAgeMeasure.js';

/**
 * A recycler ejects its products onto the tile in front of it (`vector_to_place_result`, `recycler/data.lua`), so in a
 * robot factory its chest stands there. With recyclers stacked one above another they ejected products into the
 * neighbour: the `review-fulgora-gear` run (Factorio 2.1.28) gave 0.053 of 0.272 crafts/s on circuit recycling.
 */
let catalog: DatasetCatalog;
beforeAll(async () => {
  catalog = await spaceAgeCatalog();
});

const scrapCases = robotPlanetCases.filter(({ id }) => id.startsWith('robots-fulgora-scrap-'));
const gear = scrapCases[0]!;
const standing = (entities: readonly PlacedEntity[], tile: { tx: number; ty: number }) =>
  entities.find(({ prototypeId, tx, ty }) => catalog.getEntity(prototypeId).container && tx === tile.tx && ty === tile.ty);

describe('robot factories that recycle', () => {
  it('knows the drop tile the game showed for every direction', () => {
    const probe = JSON.parse(readFileSync('tools/ingame-verify/fixtures/recycler-probe-2.1.25.json', 'utf8')) as {
      cells: Array<{ dir: PlacedEntity['dir']; dropTile: { x: number; y: number } }>;
    };
    expect(new Set(probe.cells.map(({ dir }) => dir)).size).toBe(4);
    for (const { dir, dropTile } of probe.cells) {
      expect(ejectionTile(catalog.getEntity('recycler'), { tx: 0, ty: 0, dir })).toEqual({ tx: dropTile.x, ty: dropTile.y });
    }
  });

  it('lays each recycler against its own provider', async () => {
    const { factory, issues } = await buildRobotPlanetCase(gear);
    expect(issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(renderGridToAscii(factory.blueprint, catalog).split('\n').slice(0, 4)).toEqual(['.FFFFpP.', '.FFFFir.', '.FFFFpP.', '.FFFFir.']);
    expect(factory.machines.filter(({ machineId }) => machineId === 'recycler').every(({ outputArmId }) => outputArmId === undefined)).toBe(true);
  });

  it.each(scrapCases)('$id: every recycler drops into a provider of its own', async (item) => {
    const { factory: { blueprint, providerId }, issues } = await buildRobotPlanetCase(item);
    expect(issues.filter(({ severity }) => severity === 'error')).toEqual([]);
    const recyclers = blueprint.entities.filter(({ prototypeId }) => prototypeId === 'recycler');
    const chests = recyclers.map((entity) => standing(blueprint.entities, ejectionTile(catalog.getEntity('recycler'), entity)));
    expect(chests.every((chest) => chest?.prototypeId === providerId)).toBe(true);
    expect(new Set(chests).size).toBe(recyclers.length);
    const codec = new BlueprintCodec();
    const text = codec.encode(blueprint, catalog);
    expect(codec.encode({ ...codec.fromDto(codec.decode(text), catalog, blueprint.id), label: blueprint.label }, catalog)).toBe(text);
  });

  it('the rule refuses a recycler that drops into another machine or on the ground', async () => {
    const { factory } = await buildRobotPlanetCase(gear);
    const { blueprint } = factory;
    const check = (entities: WiredBlueprint['entities']) => createRobotFactoryValidation({ intake: factory.intake, robotCount: factory.robotCount })
      .run({ ...blueprint, entities }, catalog).filter(({ code }) => code === 'ROBOTS_OUTPUT_BLOCKED').map(({ message }) => message);
    const first = blueprint.entities.find(({ prototypeId }) => prototypeId === 'recycler')!;
    const drop = ejectionTile(catalog.getEntity('recycler'), first);
    const provider = standing(blueprint.entities, drop)!;
    expect(check(blueprint.entities.filter(({ id }) => id !== provider.id))[0]).toMatch(/onto the ground/);
    // As in the refused layout: the machine above ends on the drop tile and leaves the requester free.
    const machine: PlacedEntity = { ...first, id: 9_999, dir: 'N', tx: drop.tx, ty: drop.ty - catalog.getEntity('recycler').baseHeight + 1 };
    expect(check(blueprint.entities.map((entity) => (entity.id === provider.id ? machine : entity)))[0]).toMatch(/onto recycler at/);
  });
});
