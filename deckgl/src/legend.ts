/**
 * Legends.
 *
 * "Legends are authored content, not derived from styles… Clients MAY
 * additionally derive entries from styles, but a provided legend takes
 * precedence." This module does both: it renders a Legend Object, and it can
 * derive a rough one from translated style layers for layers that carry none.
 */

import type { Legend, LegendSymbol, MapLayer } from './types.js';
import { parseColor, type Rgba } from './style/color.js';
import type { TranslatedStyleLayer } from './style/translate.js';

const css = (c: Rgba): string => `rgba(${c[0]},${c[1]},${c[2]},${(c[3] / 255).toFixed(3)})`;

/** One legend symbol as an inline SVG, sized to a 20x14 swatch. */
export function renderLegendSymbol(symbol: LegendSymbol): string {
  const color = (v: unknown, fallback = '#888'): string =>
    css(parseColor(v) ?? parseColor(fallback)!);

  switch (symbol.type) {
    case 'fill': {
      const alpha = symbol.opacity ?? 1;
      return svg(
        `<rect x="1" y="1" width="18" height="12" fill="${color(symbol.color)}" ` +
          `fill-opacity="${alpha}" ${
            symbol.outline
              ? `stroke="${color(symbol.outline)}" stroke-width="${symbol.outline_width ?? 1}"`
              : ''
          } />`
      );
    }
    case 'line': {
      const dash = symbol.dash?.length
        ? ` stroke-dasharray="${symbol.dash
            .map((d) => d * (symbol.width ?? 2))
            .join(' ')}"`
        : '';
      return svg(
        `<line x1="1" y1="7" x2="19" y2="7" stroke="${color(symbol.color)}" ` +
          `stroke-width="${symbol.width ?? 2}" stroke-opacity="${symbol.opacity ?? 1}"${dash} />`
      );
    }
    case 'circle': {
      const r = Math.min(6, symbol.radius ?? 5);
      return svg(
        `<circle cx="10" cy="7" r="${r}" fill="${color(symbol.color)}" ` +
          `fill-opacity="${symbol.opacity ?? 1}" ${
            symbol.outline
              ? `stroke="${color(symbol.outline)}" stroke-width="${symbol.outline_width ?? 1}"`
              : ''
          } />`
      );
    }
    case 'gradient': {
      const id = `g${Math.random().toString(36).slice(2, 8)}`;
      const stops = symbol.stops
        .map(
          (s, i) =>
            `<stop offset="${((i / Math.max(1, symbol.stops.length - 1)) * 100).toFixed(
              1
            )}%" stop-color="${color(s.color)}" />`
        )
        .join('');
      return svg(
        `<defs><linearGradient id="${id}">${stops}</linearGradient></defs>` +
          `<rect x="1" y="1" width="18" height="12" fill="url(#${id})" />`
      );
    }
    case 'image':
      return `<img src="${escapeAttr(symbol.href)}" alt="" width="20" height="14" style="object-fit:contain" />`;
    default:
      return svg('');
  }
}

function svg(inner: string): string {
  return `<svg width="20" height="14" viewBox="0 0 20 14" aria-hidden="true">${inner}</svg>`;
}

function escapeAttr(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function renderLegend(legend: Legend): string {
  const rows = legend.entries
    .map(
      (e) =>
        `<li class="cng-legend-entry">${renderLegendSymbol(e.symbol)}<span>${escapeAttr(
          e.label
        )}</span></li>`
    )
    .join('');
  const heading = legend.title
    ? `<div class="cng-legend-title">${escapeAttr(legend.title)}${
        legend.field ? ` <code>${escapeAttr(legend.field)}</code>` : ''
      }</div>`
    : '';
  return `${heading}<ul class="cng-legend">${rows}</ul>`;
}

/**
 * A derived legend, for layers with no authored one.
 *
 * It can only reach the constant case: a `match`, `step` or `interpolate`
 * paint value has no labels in the style, which is precisely the argument for
 * authored legends being a separate field rather than something a client
 * computes.
 */
export function legendFromStyle(
  layer: MapLayer,
  styleLayers: TranslatedStyleLayer[]
): Legend | null {
  const entries: Legend['entries'] = [];
  for (const t of styleLayers) {
    if (t.kind === 'unsupported') continue;
    const label = t.styleLayerId === `default-${t.mapLibreType}` ? layer.title ?? layer.id : t.styleLayerId;
    const fill = t.dynamicProps.getFillColor;
    const line = t.dynamicProps.getLineColor;

    if (t.mapLibreType === 'fill' || t.mapLibreType === 'fill-extrusion') {
      if (fill && !fill.featureDependent) {
        entries.push({
          label,
          symbol: {
            type: 'fill',
            color: css(fill.eval(null, 0) as Rgba),
            ...(line && !line.featureDependent ? { outline: css(line.eval(null, 0) as Rgba) } : {})
          }
        });
      }
    } else if (t.mapLibreType === 'line') {
      if (line && !line.featureDependent) {
        const width = t.dynamicProps.getLineWidth;
        entries.push({
          label,
          symbol: {
            type: 'line',
            color: css(line.eval(null, 0) as Rgba),
            width: width && !width.featureDependent ? Number(width.eval(null, 0)) : 2
          }
        });
      }
    } else if (t.mapLibreType === 'circle') {
      if (fill && !fill.featureDependent) {
        const radius = t.dynamicProps.getPointRadius;
        entries.push({
          label,
          symbol: {
            type: 'circle',
            color: css(fill.eval(null, 0) as Rgba),
            radius: radius && !radius.featureDependent ? Number(radius.eval(null, 0)) : 5,
            ...(line && !line.featureDependent ? { outline: css(line.eval(null, 0) as Rgba) } : {})
          }
        });
      }
    }
  }
  if (entries.length === 0) return null;
  return { title: layer.title ?? layer.id, entries };
}
