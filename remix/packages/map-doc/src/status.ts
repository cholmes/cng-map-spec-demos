// Per-layer status.
//
// A reader needs to know not just that a layer is off, but why: a layer its
// group knocked out reads the same as one that failed to load unless the
// client says which. The vocabulary here is deliberately small and closed, so
// the UI never invents a sentence of its own:
//
//   loading        | fetching or decoding
//   loaded         | drawn as authored
//   approximated   | drawn, but not as authored (a note says how)
//   hidden         | the author or reader turned it off
//   hidden-by-group| an exclusive group gave the slot to another member
//   skipped        | nothing was drawn, for a stated reason
//   failed         | the source could not be read
//
// (A spec addition for this vocabulary is expected; the shape is kept close to
// what a Layer Status Object would hold.)

import type { Layer } from './types.ts';
import type { PlanEntry, RenderPlan } from './render-plan.ts';
import { isDegradingPurpose } from './delivery.ts';

export type LayerStateKind = 'loading' | 'loaded' | 'approximated' | 'hidden' | 'hidden-by-group' | 'skipped' | 'failed';

export interface LayerState {
  kind: LayerStateKind;
  /** One short line, already written for a panel row. */
  text: string;
  /** The longer version, for a tooltip. */
  detail?: string;
  /** For `hidden-by-group`: the member that holds the group. */
  holderId?: string;
}

/** What the client knows about a layer it tried to draw. */
export interface LayerOutcome {
  /** `skipped` is "not drawn and not attempted": a fact about the client. */
  status: 'loading' | 'ready' | 'error' | 'skipped';
  message?: string;
  featureCount?: number;
  /** The delivery used, when it was not the canonical source. */
  deliveredAs?: string;
  /** That delivery's `purpose`, which decides whether the layer is approximated. */
  deliveredPurpose?: string;
}

const TRANSPORT = /failed to fetch|networkerror|load failed/i;

/**
 * Turn whatever the network or a decoder threw into a reason worth showing.
 * Browsers deliberately hide CORS detail, so a bare "Failed to fetch" is named
 * for what it almost always is rather than repeated verbatim.
 */
export function failureReason(message: string | undefined, href?: string): string {
  const text = (message ?? '').trim();
  if (!text) return 'The source could not be read.';
  const http = /\b(4\d\d|5\d\d)\b/.exec(text);
  if (http) {
    const code = http[1] as string;
    const named: Record<string, string> = {
      '401': 'needs credentials',
      '403': 'access denied',
      '404': 'not found',
      '429': 'rate limited',
      '500': 'server error',
      '502': 'server error',
      '503': 'server unavailable',
    };
    return `HTTP ${code}${named[code] ? ` — ${named[code]}` : ''}${href ? ` at ${hostOf(href)}` : ''}.`;
  }
  if (TRANSPORT.test(text)) {
    return `Blocked by the browser${href ? ` at ${hostOf(href)}` : ''}. Usually a missing CORS header.`;
  }
  return text.endsWith('.') ? text : `${text}.`;
}

function hostOf(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return href;
  }
}

/** The group member that is showing, for a layer an exclusive group turned off. */
export function groupHolder(plan: RenderPlan, layerId: string): PlanEntry | undefined {
  const entry = plan.entries.find((e) => e.layer.id === layerId);
  const group = entry?.group;
  // Only an exclusive group takes a member's slot; a hidden layer in an
  // independent group is plain `hidden`.
  if (group?.visibility_mode !== 'exclusive') return undefined;
  return plan.entries.find((e) => e.group?.id === group.id && e.visible);
}

export function layerState(plan: RenderPlan, entry: PlanEntry, outcome: LayerOutcome | undefined): LayerState {
  const layer = entry.layer;

  if (outcome?.status === 'error') {
    return {
      kind: 'failed',
      text: failureReason(outcome.message, layer.source.href),
      ...(outcome.message ? { detail: outcome.message } : {}),
    };
  }

  // "Not drawn and not attempted — an unsupported source type, a CRS the
  // client cannot reproject, a tiled source with no style and no
  // `source_layers`." It outranks `hidden`: a reader who turns a skipped layer
  // on still needs to be told why nothing appeared.
  if (outcome?.status === 'skipped') {
    return {
      kind: 'skipped',
      text: outcome.message ?? 'Not drawn: this client cannot read this layer.',
      detail: 'Nothing was attempted, so this is a fact about this client rather than about the server.',
    };
  }

  // A reader who switches an exclusive group sees the other member turned off.
  // Whether the plan knocked it out (both were authored visible) or an editor
  // wrote `visible: false` into the document is an implementation detail: to
  // the reader it is the same state, and it needs the same sentence.
  if (entry.hiddenByGroup || (entry.group && !entry.visible && groupHolder(plan, layer.id))) {
    const holder = groupHolder(plan, layer.id);
    const groupName = entry.group?.title ?? entry.group?.id ?? 'this group';
    return {
      kind: 'hidden-by-group',
      text: holder ? `Hidden. ${nameOf(holder.layer)} is showing in ${groupName}.` : `Hidden. ${groupName} shows one layer at a time.`,
      detail: 'Select this layer to swap the group to it.',
      ...(holder ? { holderId: holder.layer.id } : {}),
    };
  }

  if (!entry.visible) return { kind: 'hidden', text: 'Hidden.' };

  if (outcome?.status === 'loading') return { kind: 'loading', text: 'Loading…' };

  if (outcome?.message) {
    return { kind: 'approximated', text: outcome.message, detail: 'Drawn, but not exactly as the document asks.' };
  }

  if (outcome?.deliveredAs) {
    // "When it does take one it SHOULD report the layer `approximated` naming
    // the purpose": a `fallback`, `lower-fidelity` or `rendered` delivery is
    // less than the document asks for, and the reader is told which.
    if (isDegradingPurpose(outcome.deliveredPurpose)) {
      return {
        kind: 'approximated',
        text: `Drawn from the ${outcome.deliveredAs} delivery, which the document marks "${outcome.deliveredPurpose}".`,
        detail: `This client cannot read the canonical ${layer.source.type} source, so the reader is seeing less than the document asks for.`,
      };
    }
    return {
      kind: 'loaded',
      text: `Drawn from the ${outcome.deliveredAs} delivery.`,
      detail: `The canonical ${layer.source.type} source stays in the document.`,
    };
  }

  return { kind: 'loaded', text: 'Drawn.' };
}

const nameOf = (layer: Layer): string => `“${layer.title ?? layer.id}”`;

/**
 * The top-most visible layer that covers the whole viewport with opaque
 * pixels, if any. A reader switching basemaps under one of these sees nothing
 * change, so the UI has to say so.
 */
export function basemapCover(plan: RenderPlan): Layer | undefined {
  for (let i = plan.entries.length - 1; i >= 0; i--) {
    const entry = plan.entries[i] as PlanEntry;
    if (!entry.visible || entry.opacity < 0.95) continue;
    if (!coversEverything(entry.layer)) continue;
    return entry.layer;
  }
  return undefined;
}

/**
 * Imagery with no declared bounds is assumed to cover what the reader is
 * looking at: a global basemap-style raster. A layer with a `bbox` is not,
 * because the reader can navigate off it.
 */
function coversEverything(layer: Layer): boolean {
  const source = layer.source;
  const raster =
    source.type === 'wms' ||
    source.type === 'wmts' ||
    source.type === 'maplibre-style' ||
    (source.type === 'xyz' && source['format'] !== 'mvt') ||
    ((source.type === 'tilejson' || source.type === 'pmtiles' || source.type === 'ogc-tiles') && source['data_type'] === 'raster');
  if (!raster) return false;
  if (Array.isArray(layer.bbox)) return false;
  return true;
}
