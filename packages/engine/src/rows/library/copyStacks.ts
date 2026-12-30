/** A form with independent copy counts of the workshops of one recorded group: composition, copy order in the stack and measured size. */
export interface CopyStackRecord {
  /** Group ID in the row library. */
  entry: string;
  copies: Readonly<Record<string, number>>;
  /** Order found by the full search of `composeFactory`; with it the form is assembled without enumeration. */
  order: readonly string[];
  width: number;
  height: number;
  entities: number;
  /**
   * Rates, units/s, at which the form takes the main path past the underload filter: there it is smaller in area than the
   * old composer and has at most 15 % more entities. Without the field the filter judges it by whole groups.
   */
  mainPathRates?: ReadonlyArray<readonly [from: number, to: number]>;
}

/**
 * Forms with independent copy counts that the planner takes. Each is proven on the stand (`verifiedRows`) and smaller
 * than a stack of whole groups at the same rates. `electronic-circuit x6 + processing-unit x2` (7,020 tiles, 2,874
 * entities) and `production` 4/2/2 (8,188 tiles, 2,344 entities) are proven too but deliberately not here: they equal two
 * whole groups in area and entities.
 */
export const copyStacks: readonly CopyStackRecord[] = [
  {
    entry: 'pu2-red-compact-d1', copies: { 'electronic-circuit': 2, 'processing-unit': 1 },
    order: ['electronic-circuit#0', 'electronic-circuit#1', 'processing-unit#0'],
    width: 33, height: 94, entities: 1197,
    // Old composer, `auto`: 1,060 entities at 1–1.06/s (+12.9 %) and 1,190–1,478 at 1.2–1.333/s; in between 1,014–1,031 (up to +18 %).
    mainPathRates: [[1, 1.06], [1.2, 4 / 3]]
  },
  {
    entry: 'pu2-red-compact-d1', copies: { 'electronic-circuit': 5, 'processing-unit': 2 },
    order: [
      'electronic-circuit#0', 'electronic-circuit#1', 'processing-unit#0', 'electronic-circuit#2', 'electronic-circuit#3',
      'processing-unit#1', 'electronic-circuit#4'
    ],
    width: 33, height: 211, entities: 2604
  }
];
