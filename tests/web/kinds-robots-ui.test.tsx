// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { suppliedItemIssueCodes } from '@fbs/engine';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../../apps/web/src/catalog/gameCatalog';
import { I18nProvider } from '../../apps/web/src/i18n/I18nProvider';
import { placeholders } from '../../apps/web/src/i18n/translate';
import { robotsKind, robotsKindIssueCodes } from '../../apps/web/src/kinds/robots/engine';
import type { RobotsRequest } from '../../apps/web/src/kinds/robots/engine';
import { robotsKindUi } from '../../apps/web/src/kinds/robots/ui';

afterEach(cleanup);

const { en, uk } = robotsKindUi.messages;

/** Codes the engine's robot module can emit: the `ROBOTS_*` literals and the `ROBOT_FACTORY` rule code. */
function engineRobotCodes(): string[] {
  const root = path.resolve(__dirname, '../../packages/engine/src/robots');
  const codes = readdirSync(root).flatMap((file) => [...readFileSync(path.join(root, file), 'utf8').matchAll(/'(ROBOTS?_[A-Z_]+)'/g)].map(([, code]) => code!));
  return [...new Set(codes)].sort();
}

describe('robots kind messages', () => {
  it('has the same keys and placeholders in English and Ukrainian', () => {
    expect(Object.keys(uk).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en)) expect(placeholders(uk[key]!), key).toEqual(placeholders(en[key]!));
    expect(en.title).toBeTruthy();
  });

  it('names every code the engine and the kind can emit', () => {
    const codes = [...engineRobotCodes(), ...Object.values(robotsKindIssueCodes), ...Object.values(suppliedItemIssueCodes)];
    expect(codes).toContain('ROBOT_FACTORY');
    expect(codes).toContain('ROBOTS_FLEET');
    for (const code of codes) expect(en[`issue.${code}`], code).toBeTruthy();
  });

  it('names every fact and warning of a built factory', async () => {
    const request: RobotsRequest = {
      targets: [{ itemId: 'electronic-circuit', ratePerSecond: 5 }], suppliedItems: ['iron-plate', 'copper-plate'],
      sciencePacks: ['automation-science-pack', 'logistic-science-pack']
    };
    const result = await robotsKind.run(request, catalog);
    if (result.kind !== 'success') throw new Error('not built');
    for (const { key } of result.facts) expect(en[key], key).toBeTruthy();
    for (const { code } of result.issues) expect(en[`issue.${code}`], code).toBeTruthy();
    expect(result.issues.map(({ code }) => code)).toContain('ENTITY_REQUIRES_RESEARCH');
  }, 60_000);
});

function Harness({ advanced, onChange, initial }: { advanced: boolean; onChange: (request: RobotsRequest) => void; initial: RobotsRequest }) {
  const [value, setValue] = useState(initial);
  const { Form } = robotsKindUi;
  return <Form value={value} advanced={advanced} onChange={(next) => { setValue(next); onChange(next); }} />;
}

describe('robots kind form', () => {
  const initial: RobotsRequest = { targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 2 }] };

  it('shows targets and research in simple mode, nothing advanced', () => {
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><Harness advanced={false} initial={initial} onChange={onChange} /></I18nProvider>);
    expect(screen.getByText('Targets')).toBeTruthy();
    expect(screen.getByText('Research level')).toBeTruthy();
    expect(screen.queryByText(en['form.supplied.legend']!)).toBeNull();
    expect(screen.queryByText(en['form.prototypes.legend']!)).toBeNull();
    const rate = screen.getByLabelText('Rate') as HTMLInputElement;
    expect(rate.value).toBe('2');
    fireEvent.change(rate, { target: { value: '7.5' } });
    expect(onChange).toHaveBeenLastCalledWith({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 7.5 }] });
    expect((screen.getByLabelText('Rate') as HTMLInputElement).value).toBe('7.5');
  });

  it('lets the advanced mode pick supplied items, machines and network prototypes, in Ukrainian too', () => {
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="uk"><Harness advanced initial={initial} onChange={onChange} /></I18nProvider>);
    expect(screen.getByText(uk['form.supplied.legend']!)).toBeTruthy();
    fireEvent.click(screen.getByText(uk['form.supplied.add']!));
    const added = onChange.mock.lastCall![0] as RobotsRequest;
    expect(added.suppliedItems).toHaveLength(1);
    expect(added.suppliedItems![0]).not.toBe('iron-gear-wheel');
    const pole = screen.getByLabelText(uk['form.poleId']!) as HTMLSelectElement;
    const option = [...pole.options].find(({ value }) => value !== '')!;
    fireEvent.change(pole, { target: { value: option.value } });
    expect((onChange.mock.lastCall![0] as RobotsRequest).poleId).toBe(option.value);
    fireEvent.change(screen.getByLabelText(uk['form.poleId']!), { target: { value: '' } });
    expect(onChange.mock.lastCall![0] as RobotsRequest).not.toHaveProperty('poleId');
    expect(screen.getByLabelText(uk['form.inserterId']!)).toBeTruthy();
    expect(screen.getByText(uk['form.machines.legend']!)).toBeTruthy();
  });

  it('keeps the focus in the field of a supplied item after a choice', () => {
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><Harness advanced initial={{ ...initial, suppliedItems: ['iron-plate'] }} onChange={onChange} /></I18nProvider>);
    const supplied = () => within(screen.getByRole('group', { name: en['form.supplied.legend']! })).getByRole('combobox');
    const field = supplied();
    field.focus();
    fireEvent.change(field, { target: { value: 'copper plate' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect((onChange.mock.lastCall![0] as RobotsRequest).suppliedItems).toEqual(['copper-plate']);
    expect(document.activeElement).toBe(supplied());
  });

  it('takes the planet, its machines and items from the Space Age data, and drops them on the way back', async () => {
    const onChange = vi.fn();
    render(<I18nProvider initialLocale="en"><Harness advanced initial={{ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 2 }], poleId: 'small-electric-pole' }} onChange={onChange} /></I18nProvider>);
    expect(screen.queryByLabelText('Surface')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Space Age' }));
    expect(onChange).toHaveBeenLastCalledWith({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 2 }], gameData: 'space-age', surfaceId: 'nauvis' });
    const surface = await screen.findByLabelText('Surface', undefined, { timeout: 60_000 }) as HTMLSelectElement;
    // Aquilo and the platform do not suit robots: the engine refuses there.
    expect([...surface.options].map(({ value }) => value)).toEqual(['nauvis', 'vulcanus', 'gleba', 'fulgora']);
    fireEvent.change(surface, { target: { value: 'fulgora' } });
    expect((onChange.mock.lastCall![0] as RobotsRequest).surfaceId).toBe('fulgora');
    fireEvent.click(screen.getByRole('radio', { name: 'Base game' }));
    expect(onChange).toHaveBeenLastCalledWith({ targets: [{ itemId: 'iron-gear-wheel', ratePerSecond: 2 }] });
  }, 90_000);
});
