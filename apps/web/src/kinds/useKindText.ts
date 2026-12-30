import { useCallback } from 'react';
import { useI18n } from '../i18n/I18nProvider';
import { interpolate } from '../i18n/translate';
import type { MessageParams } from '../i18n/translate';
import type { FactoryKindUi } from './contract';

type KindMessages = FactoryKindUi<unknown>['messages'];

/** Text from the kind's own dictionary in the site language; a key without text is returned as is so the gap is visible. */
export function kindText(messages: KindMessages, locale: keyof KindMessages, key: string, params?: MessageParams): string {
  const template = messages[locale][key] ?? messages.en[key];
  return template === undefined ? key : interpolate(template, params);
}

export function hasKindText(messages: KindMessages, locale: keyof KindMessages, key: string): boolean {
  return messages[locale][key] !== undefined || messages.en[key] !== undefined;
}

/** The kind dictionary translator for forms: `kt('form.rate')`. */
export function useKindText(messages: KindMessages): (key: string, params?: MessageParams) => string {
  const { locale } = useI18n();
  return useCallback((key, params) => kindText(messages, locale, key, params), [messages, locale]);
}
