import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from './locales/en.json';

/**
 * UI translations. English (locales/en.json) is the reference; to add a language, copy it to
 * locales/<code>.json, translate the values and list it in RESOURCES.
 */
export const RESOURCES = { en: { translation: en } } as const;

void i18n.use(initReactI18next).init({
  resources: RESOURCES,
  lng: 'en',
  fallbackLng: 'en',
  // React escapes texts itself.
  interpolation: { escapeValue: false },
});

export default i18n;
