// Model color utilities for consistent color coding across the app
// Each model has a distinct color that follows the current theme

import { getModelById } from './models';

export type ModelType =
  | 'fable'
  | 'opus'
  | 'sonnet'
  | 'haiku'
  | 'auto'
  | 'unknown';

export function getModelType(modelId: string): ModelType {
  if (modelId === 'auto') return 'auto';
  if (modelId.includes('fable')) return 'fable';
  if (modelId.includes('opus')) return 'opus';
  if (modelId.includes('sonnet')) return 'sonnet';
  if (modelId.includes('haiku')) return 'haiku';
  // OpenAI/Codex models share colors with the equivalent Claude capability
  // class rather than receiving a separate color for every model name.
  // By tier name, so future versions (gpt-7-sol, …) color correctly unlisted.
  if (/^gpt-[\d.]+-astra/.test(modelId)) return 'fable';
  if (/^gpt-[\d.]+-sol/.test(modelId)) return 'opus';
  if (/^gpt-[\d.]+-terra/.test(modelId)) return 'sonnet';
  if (/^gpt-[\d.]+-luna/.test(modelId)) return 'haiku';
  if (modelId.includes('spark') || modelId.includes('mini')) return 'haiku';
  if (modelId === 'gpt-5.4' || modelId === 'gpt-5.4-codex') return 'opus';
  if (modelId.startsWith('codex') || modelId.startsWith('gpt-')) return 'sonnet';
  return 'unknown';
}

export function getShortModelName(model: string): string {
  if (model === 'auto') return 'Auto';
  // Live catalog label first; the table below covers ids no longer listed.
  const known = getModelById(model);
  if (known) return known.label;
  if (model.includes('fable')) {
    if (model.includes('fable-5-2')) return 'Fable 5.2';
    if (model.includes('fable-5-1')) return 'Fable 5.1';
    return 'Fable 5';
  }
  if (model.includes('opus')) {
    if (model.includes('opus-5-6')) return 'Opus 5.6';
    if (model.includes('opus-5-5')) return 'Opus 5.5';
    if (model.includes('opus-5')) return 'Opus 5';
    if (model.includes('opus-4-8')) return 'Opus 4.8';
    if (model.includes('opus-4-7')) return 'Opus 4.7';
    if (model.includes('opus-4-6')) return 'Opus 4.6';
    return 'Opus';
  }
  if (model.includes('sonnet')) {
    if (model.includes('sonnet-5')) return 'Sonnet 5';
    return 'Sonnet';
  }
  if (model.includes('haiku')) return 'Haiku';
  // OpenAI models
  if (model.startsWith('codex-mini')) return 'Codex Mini';
  if (model.startsWith('codex')) return 'Codex';
  if (model === 'gpt-6.1-sol') return '6.1 Sol';
  if (model === 'gpt-6.1-terra') return '6.1 Terra';
  if (model === 'gpt-6-astra') return '6 Astra';
  if (model === 'gpt-6-sol') return '6 Sol';
  if (model === 'gpt-6-luna') return '6 Luna';
  if (model === 'gpt-5.6-sol') return '5.6 Sol';
  if (model === 'gpt-5.6-terra') return '5.6 Terra';
  if (model === 'gpt-5.6-luna') return '5.6 Luna';
  if (model === 'gpt-5.5') return '5.5';
  if (model === 'gpt-5.4' || model === 'gpt-5.4-codex') return '5.4';
  if (model === 'gpt-5-mini' || model === 'gpt-5.4-mini') return '5.4 Mini';
  if (model === 'gpt-5.3-codex-spark') return '5.3 Spark';
  if (model === 'gpt-5.3-codex') return '5.3 Codex';
  if (model === 'gpt-5.2-codex') return '5.2 Codex';
  if (model === 'gpt-5-codex') return '5 Codex';
  if (model.startsWith('gpt-')) return model;
  const parts = model.split('-');
  return parts[parts.length - 1] || model;
}

// Background colors for selected/active state - uses theme model colors
export function getModelBgColor(modelId: string): string {
  const type = getModelType(modelId);
  switch (type) {
    case 'auto': return 'bg-gradient-to-r from-purple-500 to-amber-500';
    case 'fable': return 'bg-model-fable';
    case 'opus': return 'bg-model-opus';
    case 'sonnet': return 'bg-model-sonnet';
    case 'haiku': return 'bg-model-haiku';
    default: return 'bg-accent';
  }
}

// Lighter background colors for badges/pills - uses theme model colors
export function getModelBadgeBgColor(modelId: string): string {
  const type = getModelType(modelId);
  switch (type) {
    case 'auto': return 'bg-gradient-to-r from-purple-500/20 to-amber-500/20';
    case 'fable': return 'bg-model-fable/20';
    case 'opus': return 'bg-model-opus/20';
    case 'sonnet': return 'bg-model-sonnet/20';
    case 'haiku': return 'bg-model-haiku/20';
    default: return 'bg-accent/20';
  }
}

// Text colors for badges/labels - uses theme model colors
export function getModelTextColor(modelId: string): string {
  const type = getModelType(modelId);
  switch (type) {
    case 'auto': return 'text-purple-400';
    case 'fable': return 'text-model-fable';
    case 'opus': return 'text-model-opus';
    case 'sonnet': return 'text-model-sonnet';
    case 'haiku': return 'text-model-haiku';
    default: return 'text-accent';
  }
}

// Ring/border colors for focus states - uses theme model colors
export function getModelRingColor(modelId: string): string {
  const type = getModelType(modelId);
  switch (type) {
    case 'auto': return 'ring-purple-400';
    case 'fable': return 'ring-model-fable';
    case 'opus': return 'ring-model-opus';
    case 'sonnet': return 'ring-model-sonnet';
    case 'haiku': return 'ring-model-haiku';
    default: return 'ring-accent';
  }
}

// Hover background colors for unselected buttons - uses theme model colors
export function getModelHoverBgColor(modelId: string): string {
  const type = getModelType(modelId);
  switch (type) {
    case 'auto': return 'hover:bg-purple-500/10';
    case 'fable': return 'hover:bg-model-fable/10';
    case 'opus': return 'hover:bg-model-opus/10';
    case 'sonnet': return 'hover:bg-model-sonnet/10';
    case 'haiku': return 'hover:bg-model-haiku/10';
    default: return 'hover:bg-accent/10';
  }
}
