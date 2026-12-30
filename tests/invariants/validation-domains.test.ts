import { describe, expect, it } from 'vitest';
import type { PlacedEntity, SpatialBlueprintIR } from '@fbs/ir';
import { entityBlockIndex, validationDomains } from '../../packages/engine/src/assemblers/compactBlueprint.js';
import type { CompactBlueprint, PackedBlock } from '../../packages/engine/src/assemblers/compactBlueprint.js';
import { toPortSpec } from '../../packages/engine/src/stamps/blockPorts.js';

type Range = Pick<PackedBlock, 'firstEntityId' | 'entityCount'>;

/** A fixed sequence of numbers in `[0, 1)`, so every run checks the same range lists. */
function sequence(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state / 2 ** 32;
  };
}

/** Range lists the composers give (disjoint, gaps, empty blocks, any order) and ones they do not (overlaps). */
function rangeLists(): { name: string; blocks: Range[] }[] {
  const lists: { name: string; blocks: Range[] }[] = [
    { name: 'none', blocks: [] },
    { name: 'adjacent', blocks: [{ firstEntityId: 0, entityCount: 3 }, { firstEntityId: 3, entityCount: 2 }] },
    { name: 'empty and negative', blocks: [{ firstEntityId: 4, entityCount: 0 }, { firstEntityId: 2, entityCount: -3 }, { firstEntityId: 1, entityCount: 4 }] },
    { name: 'same start', blocks: [{ firstEntityId: 5, entityCount: 0 }, { firstEntityId: 5, entityCount: 2 }, { firstEntityId: 5, entityCount: 0 }] },
    { name: 'nested', blocks: [{ firstEntityId: 0, entityCount: 10 }, { firstEntityId: 2, entityCount: 3 }] },
    { name: 'nested, inner first', blocks: [{ firstEntityId: 2, entityCount: 3 }, { firstEntityId: 0, entityCount: 10 }] },
    { name: 'duplicate', blocks: [{ firstEntityId: 1, entityCount: 3 }, { firstEntityId: 1, entityCount: 3 }] }
  ];
  const next = sequence(7);
  for (let list = 0; list < 40; list++) {
    const blocks: Range[] = [];
    let id = Math.floor(next() * 3);
    for (let block = Math.floor(next() * 12); block > 0; block--) {
      const entityCount = Math.floor(next() * 6) - (next() < 0.1 ? 2 : 0);
      blocks.push({ firstEntityId: id, entityCount });
      id += Math.max(entityCount, 0) + (next() < 0.4 ? Math.floor(next() * 4) : 0);
    }
    // Shuffled, and every fourth list with one range stretched over its neighbours.
    for (let at = blocks.length - 1; at > 0; at--) {
      const other = Math.floor(next() * (at + 1));
      [blocks[at], blocks[other]] = [blocks[other]!, blocks[at]!];
    }
    if (list % 4 === 3 && blocks.length > 1) blocks[0] = { ...blocks[0]!, entityCount: blocks[0]!.entityCount + 7 };
    lists.push({ name: `generated ${list}`, blocks });
  }
  return lists;
}

/** `validationDomains` as it was written before the one-pass split: a filter over every entity per block. */
function referenceDomains(bp: CompactBlueprint): SpatialBlueprintIR[] {
  return bp.composition.blocks.map(({ id, tx, ty, width, height, firstEntityId, entityCount, ports, production }) => {
    const entities = bp.entities.filter((entity) => entity.id >= firstEntityId && entity.id < firstEntityId + entityCount)
      .map((entity) => ({ ...entity, tx: entity.tx - tx, ty: entity.ty - ty }));
    const localPorts = ports.map((port) => ({ ...port, tx: port.tx - tx, ty: port.ty - ty }));
    return { id, label: id, width, height, entities, production, ports: localPorts,
      inputs: localPorts.filter(({ direction }) => direction === 'in').map(toPortSpec),
      outputs: localPorts.filter(({ direction }) => direction === 'out').map(toPortSpec) };
  });
}

/** A composed blueprint over the ranges, with entities in shuffled ID order and some outside every block. */
function composed(blocks: Range[], seed: number): CompactBlueprint {
  const next = sequence(seed);
  const last = Math.max(4, ...blocks.map(({ firstEntityId, entityCount }) => firstEntityId + entityCount + 2));
  const entities: PlacedEntity[] = [];
  for (let id = -1; id < last; id++) {
    entities.push({ id, prototypeId: 'transport-belt', tx: id, ty: id % 3, dir: 'E' });
  }
  for (let at = entities.length - 1; at > 0; at--) {
    const other = Math.floor(next() * (at + 1));
    [entities[at], entities[other]] = [entities[other]!, entities[at]!];
  }
  return {
    id: 'composed', label: 'composed', width: 40, height: 40, entities, inputs: [], outputs: [], production: [], ports: [],
    composition: {
      blocks: blocks.map((range, index) => ({ ...range, id: `block-${index}`, tx: index, ty: 2 * index, width: 5, height: 4,
        production: [],
        ports: [{ id: `p${index}`, side: index % 2 ? 'W' as const : 'E' as const, direction: index % 2 ? 'in' as const : 'out' as const, kind: 'item' as const,
          resourceId: 'iron-plate', ratePerSecond: 1, capacity: 15, tx: index + 1, ty: 2 * index }] })),
      beltFlows: [],
      fluidGroups: []
    }
  };
}

describe('validation domains of a composed blueprint', () => {
  it('finds the block of an entity ID as the linear search over the blocks does', () => {
    for (const { name, blocks } of rangeLists()) {
      const blockOf = entityBlockIndex(blocks);
      const last = Math.max(0, ...blocks.map(({ firstEntityId, entityCount }) => firstEntityId + Math.abs(entityCount)));
      for (let id = -3; id <= last + 3; id++) {
        const expected = blocks.findIndex(({ firstEntityId, entityCount }) => id >= firstEntityId && id < firstEntityId + entityCount);
        expect(blockOf(id), `${name}, entity ${id}`).toBe(expected);
      }
    }
  });

  it('splits a composed blueprint into the same blocks as a filter per block', () => {
    for (const [index, { name, blocks }] of rangeLists().entries()) {
      const bp = composed(blocks, index + 1);
      expect(validationDomains(bp), name).toStrictEqual(referenceDomains(bp));
    }
  });

  it('leaves a blueprint without a composition whole', () => {
    const bp = composed([{ firstEntityId: 0, entityCount: 2 }], 1) as Partial<CompactBlueprint>;
    delete bp.composition;
    const plain = bp as SpatialBlueprintIR;
    expect(validationDomains(plain)).toEqual([plain]);
  });
});
