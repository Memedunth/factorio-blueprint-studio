import type { IGameDataCatalog, IValidationRule, SpatialBlueprintIR, ValidationIssue } from '@fbs/ir';
import { withNetworkCache } from '../grid/networkCache.js';
import { getEntityFootprint } from '../grid/tileGrid.js';

/** The largest blueprint area (tiles) checked on a flat grid; larger ones use string keys throughout. */
const maxGridTiles = 1 << 24;

/**
 * The first entity on each tile: a flat grid inside the blueprint's bounds, string keys outside them (an entity out of
 * bounds is an error of its own, but its tiles still collide). The same answers as a map of `"tx,ty"` keys.
 */
class TileOwners {
  private readonly owners: Float64Array;
  private readonly taken: Uint8Array;
  private readonly outside = new Map<string, number>();

  constructor(private readonly width: number, private readonly height: number) {
    const inside = width > 0 && height > 0 && width * height <= maxGridTiles;
    this.owners = new Float64Array(inside ? width * height : 0);
    this.taken = new Uint8Array(this.owners.length);
  }

  /** The entity already on the tile, or `undefined` after recording `id` there. */
  claim(tx: number, ty: number, id: number): number | undefined {
    if (this.owners.length && Number.isInteger(tx) && Number.isInteger(ty)
      && tx >= 0 && ty >= 0 && tx < this.width && ty < this.height) {
      const index = ty * this.width + tx;
      if (this.taken[index]) return this.owners[index];
      this.taken[index] = 1;
      this.owners[index] = id;
      return undefined;
    }
    const key = `${tx},${ty}`;
    const prev = this.outside.get(key);
    if (prev === undefined) this.outside.set(key, id);
    return prev;
  }
}

export class NoOverlapRule implements IValidationRule {
  readonly code = 'NO_OVERLAP';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const occupied = new TileOwners(bp.width, bp.height);
    const issues: ValidationIssue[] = [];
    for (const e of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      for (let dx = 0; dx < width; dx++) {
        for (let dy = 0; dy < height; dy++) {
          const prev = occupied.claim(e.tx + dx, e.ty + dy, e.id);
          if (prev !== undefined) {
            issues.push({
              code: this.code,
              severity: 'error',
              message: `Collision at tile (${e.tx + dx}, ${e.ty + dy}) between entities #${prev} and #${e.id}`,
              blockId: bp.id,
              entityIds: [prev, e.id],
              tile: { tx: e.tx + dx, ty: e.ty + dy }
            });
          }
        }
      }
    }
    return issues;
  }
}

export class BoundsConsistencyRule implements IValidationRule {
  readonly code = 'BOUNDS_CONSISTENCY';

  validate(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    for (const e of bp.entities) {
      const { width, height } = getEntityFootprint(catalog.getEntity(e.prototypeId), e.dir);
      if (e.tx < 0 || e.ty < 0 || e.tx + width > bp.width || e.ty + height > bp.height) {
        issues.push({
          code: this.code,
          severity: 'error',
          message: `Entity #${e.id} (${e.prototypeId}) exceeds blueprint bounds ${bp.width}x${bp.height}`,
          blockId: bp.id,
          entityIds: [e.id],
          tile: { tx: e.tx, ty: e.ty }
        });
      }
    }
    return issues;
  }
}

export class ValidationPipeline {
  constructor(private readonly rules: readonly IValidationRule[]) {}

  /** The rules of one run share the networks of the blueprint (`networkCache.ts`), so a rule must not change either. */
  run(bp: SpatialBlueprintIR, catalog: IGameDataCatalog): ValidationIssue[] {
    return withNetworkCache(() => this.rules.flatMap((r) => r.validate(bp, catalog)));
  }

  /**
   * Runs the rules in order until `stop` says the caller's verdict is known: `stop` sees the issues so far and the codes
   * of the rules not yet run. `complete` is false when rules were skipped; `run` on the same blueprint then gives the
   * full list, which begins with these issues. A composer that only needs to know whether a candidate fails skips the
   * expensive lane and steady-state rules once a cheaper rule has rejected it. `skip` leaves out one rule whose issues
   * cannot change the caller's verdict (then `complete` is `false` too) and still runs the later ones.
   */
  runUntil(bp: SpatialBlueprintIR, catalog: IGameDataCatalog,
    stop: (issues: readonly ValidationIssue[], remaining: readonly string[]) => boolean,
    skip?: (code: string, issues: readonly ValidationIssue[]) => boolean,
    known?: { code: string; issues: readonly ValidationIssue[] }): { issues: ValidationIssue[]; complete: boolean } {
    return withNetworkCache(() => this.rulesUntil(bp, catalog, stop, skip, known));
  }

  private rulesUntil(bp: SpatialBlueprintIR, catalog: IGameDataCatalog,
    stop: Parameters<ValidationPipeline['runUntil']>[2],
    skip: Parameters<ValidationPipeline['runUntil']>[3],
    known: Parameters<ValidationPipeline['runUntil']>[4]): { issues: ValidationIssue[]; complete: boolean } {
    const issues: ValidationIssue[] = [];
    let complete = true;
    for (const [index, rule] of this.rules.entries()) {
      if (skip?.(rule.code, issues)) complete = false;
      else issues.push(...(known?.code === rule.code ? known.issues : rule.validate(bp, catalog)));
      if (index + 1 < this.rules.length && stop(issues, this.rules.slice(index + 1).map(({ code }) => code))) {
        return { issues, complete: false };
      }
    }
    return { issues, complete };
  }

  /**
   * The rule `code` alone first, the others on demand. `rest` gives what `runUntil` with the same `stop` and
   * `skip` gives, without running that rule again: its issues take its place (the blueprint must not change in between).
   * Without a rule of that code, `issues` is empty and `rest` runs every rule.
   */
  runFirst(bp: SpatialBlueprintIR, catalog: IGameDataCatalog, code: string): {
    issues: ValidationIssue[];
    rest: (stop: Parameters<ValidationPipeline['runUntil']>[2], skip?: Parameters<ValidationPipeline['runUntil']>[3])
      => { issues: ValidationIssue[]; complete: boolean };
  } {
    const rule = this.rules.find((candidate) => candidate.code === code);
    const issues = rule ? rule.validate(bp, catalog) : [];
    return {
      issues,
      rest: (stop, skip) => this.runUntil(bp, catalog, stop, skip, rule && { code, issues })
    };
  }

  /** The same pipeline without the rules of the given codes. */
  without(...codes: string[]): ValidationPipeline {
    return new ValidationPipeline(this.rules.filter(({ code }) => !codes.includes(code)));
  }
}

/** `runUntil` stop for callers that only need to know whether a blueprint has an `error`: the first one decides. */
export const stopAtFirstError = (issues: readonly ValidationIssue[]): boolean => issues.some(({ severity }) => severity === 'error');
