// The language of the interface. To add one, add a file in locales/ and an entry here.
import en from './locales/en.js';
import pl from './locales/pl.js';
import uk from './locales/uk.js';

export const TEXTS = { en, pl, uk };
export const LANGUAGES = { en: 'English', pl: 'Polski', uk: 'Українська' };

export let lang = 'en';
export const setLang = (id) => { lang = TEXTS[id] ? id : 'en'; };

/** The system's language when OpenCLI speaks it, else English. */
export function systemLang() {
  const id = Intl.DateTimeFormat().resolvedOptions().locale.slice(0, 2);
  return TEXTS[id] ? id : 'en';
}

/** The text for a key in the current language. Texts with values in them are functions. */
export function t(key, ...values) {
  const text = TEXTS[lang][key] ?? en[key] ?? key;
  return typeof text === 'function' ? text(...values) : text;
}
