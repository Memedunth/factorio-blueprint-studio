import type { BuildCost, BuildingList } from './billOfMaterials';

/**
 * A text cell: spreadsheets run a cell that starts with one of these characters as a formula, so it gets an apostrophe. Many
 * languages separate columns with a semicolon, so a name with one is quoted too.
 */
function cell(text: string): string {
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",;\t\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** Three decimals as in the report, always with a point and without a thousands separator. */
const amountCell = (value: number) => value.toFixed(3).replace(/\.?0+$/, '');

/**
 * The materials report as CSV (RFC 4180). Only the names depend on the site language. One item may be both a building and
 * an intermediate, so the last column says which list the row is from. The mark at the start tells Excel that it is UTF-8.
 */
export function materialsCsv({ buildings, modules, unplaceable }: BuildingList, { raw, intermediates, unresolved }: BuildCost, name: (id: string) => string): string {
  const counted = { buildings, modules, raw, intermediates, unresolved, unplaceable };
  const rows = Object.entries(counted).flatMap(([list, items]) => items.map((entry) =>
    [cell(entry.itemId), cell(name(entry.itemId)), amountCell('amount' in entry ? entry.amount : entry.count), list]));
  return `\uFEFF${[['item_id', 'name', 'amount', 'list'], ...rows].map((row) => `${row.join(',')}\r\n`).join('')}`;
}
