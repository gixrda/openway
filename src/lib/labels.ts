import type { Certainty, FeatureKind, ReportCategory } from '../../shared/types.ts';

// I testi delle etichette (categorie, stati, livelli di certezza) stanno nei dizionari in src/i18n:
// qui resta solo ciò che non dipende dalla lingua.
export const CATEGORY_ICON: Record<ReportCategory, FeatureKind | 'other'> = {
  steps: 'steps', kerb: 'kerb', obstructed_sidewalk: 'barrier', uneven_surface: 'surface',
  slope: 'incline', crossing: 'crossing', other: 'other',
};

export const CERTAINTY_CLASS = {
  known_obstacle: 'known', possible_issue: 'possible', positive_info: 'positive', info: 'info',
} as const satisfies Record<Certainty, string>;
