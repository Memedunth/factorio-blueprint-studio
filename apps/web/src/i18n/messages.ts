import type site from './locales/en/site';

/** Keys of the interface texts: `locales/en/site.ts` is their source. */
export type MessageKey = keyof typeof site;
export type Messages = Readonly<Record<MessageKey, string>>;
