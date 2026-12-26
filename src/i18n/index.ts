import { useCallback } from 'react';
import { en, type TranslationKey as TableKey } from './en';
import { ko } from './ko';
import { ja } from './ja';
import { zh } from './zh';
import { fr } from './fr';
import { de } from './de';
import { it } from './it';
import { es } from './es';
import { inputHold, type InputHoldTextKey } from './inputHold';
import { shareEn, shareKo, type ShareTextKey } from './share';
import { useConfig } from '../config/ConfigContext';

export type Locale = 'en' | 'ko' | 'ja' | 'zh' | 'fr' | 'de' | 'it' | 'es';
export type TranslationKey = TableKey | ShareTextKey | InputHoldTextKey;

export const LOCALE_LABELS: Record<Locale, string> = {
  en: 'English',
  ko: '한국어',
  ja: '日本語',
  zh: '中文',
  fr: 'Français',
  de: 'Deutsch',
  it: 'Italiano',
  es: 'Español',
};

// share.ts has no other language yet: a key a table does not have falls back to English below.
const translations: Record<Locale, Partial<Record<TranslationKey, string>>> & { en: Record<TranslationKey, string> } = {
  en: { ...en, ...shareEn, ...inputHold.en }, ko: { ...ko, ...shareKo, ...inputHold.ko },
  ja: { ...ja, ...inputHold.ja }, zh: { ...zh, ...inputHold.zh }, fr: { ...fr, ...inputHold.fr },
  de: { ...de, ...inputHold.de }, it: { ...it, ...inputHold.it }, es: { ...es, ...inputHold.es },
};

/** React hook for translations — reads language from OctoConfig */
export function useTranslation() {
  const { config } = useConfig();
  const locale: Locale = (config.language as Locale) || 'en';

  const t = useCallback((key: TranslationKey, fallback?: string): string => {
    return translations[locale]?.[key] ?? translations.en[key] ?? fallback ?? key;
  }, [locale]);

  return { t, locale };
}

/** Non-hook getter for use outside React components */
export function getTranslation(locale: Locale, key: TranslationKey, fallback?: string): string {
  return translations[locale]?.[key] ?? translations.en[key] ?? fallback ?? key;
}
