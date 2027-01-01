import type { FactoryReport, MachineReport, Shortfall } from '@fbs/engine';
import type { SpatialBlueprintIR } from '@fbs/ir';

const percent = (share: number) => `${(100 * share).toFixed(1)} %`;
const perSecond = (rate: number) => (rate < 10 ? rate.toFixed(3) : rate.toFixed(2));

/** Lines up columns; the first is text, the others are numbers unless `text` says otherwise. */
function table(rows: readonly (readonly string[])[], text: readonly number[] = [0]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => (text.includes(column) ? cell.padEnd(widths[column]!) : cell.padStart(widths[column]!))).join('  ')}`.trimEnd());
}

const reasonText = (reason: string) => ({ output: 'room for the product', circuit: 'its circuit condition', fuel: 'fuel' })[reason] ?? reason;

const causeText: Record<Shortfall['cause'], (item: string) => string> = {
  supply: (item) => `too little ${item} comes in from outside`,
  transport: (item) => `${item} is there, but too little of it gets where it is needed: look at lanes, splitters and inserters on its way`,
  capacity: (item) => `the machines that make ${item} work all the time and are too few`,
  circuit: (item) => `a circuit condition holds back the machines that make ${item}`,
  loop: (item) => `the chain closes on ${item}: its makers wait for each other`
};

/** The report of one blueprint for the terminal. */
export function reportText(report: FactoryReport, { label, width, height, entities }: SpatialBlueprintIR, hasPlan = true): string[] {
  const at = new Map(entities.map((entity) => [entity.id, entity]));
  const place = (entityId: number) => `(${at.get(entityId)!.tx}, ${at.get(entityId)!.ty})`;
  const lines = [`${label ?? 'Blueprint'}: ${width}×${height}, ${entities.length} entities, ${Math.round(report.seconds / 60)} min of game time`];
  if (!report.complete) lines.push(`  The event limit cut the run short: ${report.measuredSeconds ? 'the rates are of a factory that still fills' : 'nothing was measured'}.`);
  else if (!report.settled) lines.push('  The flows did not settle: still filling, or working in waves. The rates are an average of the second half.');

  lines.push('', hasPlan ? 'Output, items/s' : 'Output, items/s (the plan is its machines at full speed)');
  if (!report.outputs.length) lines.push('  No product leaves this blueprint.');
  else lines.push(...table([['', 'simulated', 'plan', 'share'], ...report.outputs.map(({ itemId, rate, planned }) =>
    [itemId, perSecond(rate), perSecond(planned), planned ? percent(rate / planned) : ''])]));

  const taken = new Map<string, { rate: number; planned: number }>();
  for (const { itemId, direction, rate, planned } of report.ports) {
    if (direction !== 'in') continue;
    const sum = taken.get(itemId) ?? { rate: 0, planned: 0 };
    taken.set(itemId, { rate: sum.rate + rate, planned: sum.planned + planned });
  }
  if (taken.size) lines.push('', 'Input on belts, items/s', ...table([['', 'taken', hasPlan ? 'plan' : 'limit'], ...[...taken].map(([itemId, { rate, planned }]) => [itemId, perSecond(rate), perSecond(planned)])]));

  const groups = new Map<string, MachineReport[]>();
  for (const machine of report.machines) (groups.get(machine.recipeId) ?? groups.set(machine.recipeId, []).get(machine.recipeId)!).push(machine);
  const rows = [...groups].map(([recipeId, machines]) => {
    const planned = machines.reduce((sum, machine) => sum + machine.planned, 0);
    const waits = new Map<string, number>();
    for (const machine of machines) for (const { reason, share } of machine.waits) waits.set(reason, (waits.get(reason) ?? 0) + share / machines.length);
    return {
      made: planned ? machines.reduce((sum, { rate }) => sum + rate, 0) / planned : 1, recipeId, count: machines.length,
      working: machines.reduce((sum, machine) => sum + machine.working, 0) / machines.length,
      waits: [...waits].filter(([, share]) => share >= 0.01).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([reason, share]) => `${percent(share)} for ${reasonText(reason)}`).join(', ')
    };
  }).sort((a, b) => a.made - b.made || (a.recipeId < b.recipeId ? -1 : 1));
  lines.push('', 'Machines', ...table([['recipe', 'count', hasPlan ? 'of plan' : 'of speed', 'at work', 'waits'],
    ...rows.map(({ recipeId, count, made, working, waits }) => [recipeId, String(count), percent(made), percent(working), waits])], [0, 4]));

  const { shortfall } = report;
  if (shortfall) {
    lines.push('', `${shortfall.itemId} falls short: ${perSecond(shortfall.rate)} of ${perSecond(shortfall.planned)}/s`);
    shortfall.chain.forEach(({ recipeId, made, entityId, waiting, waitsFor }, step) => {
      const first = step === shortfall.chain.length - 1 ? 'the first machine that starves' : 'worst';
      lines.push(`  ${recipeId} at ${percent(made)}: waits for ${waitsFor} up to ${percent(waiting)} of the time (${first} at ${place(entityId)})`);
    });
    lines.push(`  Cause: ${causeText[shortfall.cause](shortfall.causeItemId)}.`);
  }
  return lines;
}
