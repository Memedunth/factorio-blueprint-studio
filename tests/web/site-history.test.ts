// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { changeSite, dropSiteStep, historyKey, isTextField, openSite, redoSite, undoSite } from '../../apps/web/src/map/siteHistory';
import type { SiteHistory } from '../../apps/web/src/map/siteHistory';
import { defaultMapSettings } from '../../apps/web/src/map/mapSettings';
import type { SavedPiece, SavedSite } from '../../apps/web/src/map/siteStore';

const piece = (x: number): SavedPiece => ({ id: 'piece-1', label: 'Block', blueprint: { version: 0 }, turns: 0, x, y: 0 });
const block = piece(0);
const empty: SavedSite = { schema: 1, settings: { seed: 1, planet: 'nauvis', game: '2.1', ...defaultMapSettings }, pieces: [] };
const move = (history: SiteHistory, x: number, group?: string) => changeSite(history, { ...history.site, pieces: [{ ...block, x }] }, group);
const places = (history: SiteHistory) => history.site.pieces.map(({ x }) => x);

it('joins the changes of one group into one step, and nothing else', () => {
  let history = move(openSite(empty), 0);
  for (const x of [1, 2, 3]) history = move(history, x, 'drag:1');
  for (const x of [4, 5]) history = move(history, x, 'drag:2');
  expect(history.past).toHaveLength(3);
  history = undoSite(history);
  expect(places(history)).toEqual([3]);
  // The step is closed by undo: the same group begins a new one.
  history = undoSite(move(history, 9, 'drag:2'));
  expect(places(history)).toEqual([3]);
  history = undoSite(undoSite(history));
  expect(places(history)).toEqual([]);
  expect(undoSite(history)).toBe(history);
  history = redoSite(redoSite(redoSite(history)));
  expect(places(history)).toEqual([9]);
  expect(redoSite(history)).toBe(history);
});

it('a new change removes the steps forward, and a change of nothing is not a step', () => {
  let history = undoSite(move(move(openSite(empty), 0), 1));
  history = move(history, 0);
  expect(history.future).toHaveLength(1);
  history = move(history, 7);
  expect(history.future).toHaveLength(0);
  const { past } = history;
  history = move(move(history, 8, 'drag:1'), 7, 'drag:1');
  expect(history.past).toEqual(past);
  expect(places(history)).toEqual([7]);
});

it('keeps map settings and the removed base, and a cancelled drag leaves no trace', () => {
  const base = { ...block, id: 'base', locked: true };
  let history = changeSite(openSite({ ...empty, base }), empty);
  history = changeSite(history, { ...history.site, settings: { ...empty.settings, seed: 2 } });
  expect(history.past).toHaveLength(1);
  history = undoSite(history);
  expect(history.site).toMatchObject({ base, settings: { seed: 2 } });
  history = redoSite(history);
  expect('base' in history.site).toBe(false);
  const moved = move(move(history, 5, 'drag:1'), 6, 'drag:1');
  const dropped = dropSiteStep(moved, 'drag:1');
  expect(dropped.site).toEqual(history.site);
  expect([dropped.past.length, dropped.future.length]).toEqual([history.past.length, 0]);
  expect(dropSiteStep(moved, 'drag:2')).toBe(moved);
  // A pinch that began as a drag of a block does not cost the steps forward.
  const undone = undoSite(move(move(openSite(empty), 0), 1));
  expect(dropSiteStep(move(undone, 5, 'drag:3'), 'drag:3')).toMatchObject({ site: undone.site, past: undone.past, future: undone.future });
  expect(move(move(undone, 5, 'drag:4'), 0, 'drag:4').future).toEqual(undone.future);
});

it('remembers a limited number of steps', () => {
  let history = openSite(empty);
  for (let x = 0; x < 500; x++) history = move(history, x);
  expect(history.past.length).toBeLessThanOrEqual(100);
  expect(places(undoSite(history))).toEqual([498]);
});

it('knows the keys on any keyboard and leaves text fields alone', () => {
  const key = (values: KeyboardEventInit) => historyKey(new KeyboardEvent('keydown', values));
  expect(key({ key: 'z', code: 'KeyZ', ctrlKey: true })).toBe('undo');
  expect(key({ key: 'z', code: 'KeyZ', metaKey: true })).toBe('undo');
  expect(key({ key: 'Z', code: 'KeyZ', metaKey: true, shiftKey: true })).toBe('redo');
  expect(key({ key: 'y', code: 'KeyY', ctrlKey: true })).toBe('redo');
  // Ukrainian letters go by the place of the key; a German keyboard has Z in the place of Y.
  expect(key({ key: 'я', code: 'KeyZ', ctrlKey: true })).toBe('undo');
  expect(key({ key: 'z', code: 'KeyY', ctrlKey: true })).toBe('undo');
  for (const other of [{ key: 'z', code: 'KeyZ' }, { key: 'y', code: 'KeyY', metaKey: true }, { key: 'z', code: 'KeyZ', ctrlKey: true, altKey: true }]) expect(key(other)).toBeUndefined();
  const field = (html: string) => {
    document.body.innerHTML = html;
    return isTextField(document.body.firstElementChild);
  };
  expect(['<input>', '<input type="number">', '<textarea></textarea>'].map(field)).toEqual([true, true, true]);
  expect(['<input type="checkbox">', '<button></button>', '<select></select>', '<canvas></canvas>'].map(field)).toEqual([false, false, false, false]);
});
