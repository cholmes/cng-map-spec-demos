/**
 * MapLibre style layers -> deck.gl layer descriptions.
 *
 * This module is deliberately free of deck.gl imports: it produces plain
 * descriptions, so the whole translation can be unit-tested under Node with
 * no WebGL context. `src/layers.ts` turns a description into a real layer.
 *
 * The shape of the problem: a MapLibre paint property is a *value with a
 * language* — it may be a constant, a function of the feature, a function of
 * the camera, or both. A deck.gl prop is either a constant or an accessor
 * `(datum) => value`, and accessors are not re-run when the camera moves.
 * So every property goes through `PropValue`, which records which of the two
 * dependencies it has, and `materialize(zoom)` collapses the camera
 * dependency by binding a zoom and emitting either a constant or an accessor.
 */

import { compile, type Compiled, type FeatureLike } from './expressions.js';
import { parseColor, type Rgba } from './color.js';
import type { Diagnostic, MapLibreStyleLayer } from '../types.js';

/* ------------------------------------------------------------------ *
 * Property values
 * ------------------------------------------------------------------ */

export interface PropValue<T = unknown> {
  zoomDependent: boolean;
  featureDependent: boolean;
  eval: (feature: FeatureLike | null, zoom: number) => T;
}

function prop<T>(c: Compiled, fallback: T, coerce?: (v: unknown) => T): PropValue<T> {
  return {
    zoomDependent: c.zoomDependent,
    featureDependent: c.featureDependent,
    eval: (f, z) => {
      const v = c.eval(f, z);
      if (v === undefined || v === null) return fallback;
      return coerce ? coerce(v) : (v as T);
    }
  };
}

const constant = <T,>(v: T): PropValue<T> => ({
  zoomDependent: false,
  featureDependent: false,
  eval: () => v
});

/* ------------------------------------------------------------------ *
 * The translated description
 * ------------------------------------------------------------------ */

export type DeckLayerKind = 'geojson' | 'text' | 'heatmap' | 'unsupported';

/** Which GeoJSON geometry types a given MapLibre layer type can draw. */
export const GEOMETRY_FOR_TYPE: Record<string, string[]> = {
  fill: ['Polygon', 'MultiPolygon'],
  'fill-extrusion': ['Polygon', 'MultiPolygon'],
  // A MapLibre `line` layer also strokes polygon rings.
  line: ['LineString', 'MultiLineString', 'Polygon', 'MultiPolygon'],
  circle: ['Point', 'MultiPoint'],
  symbol: ['Point', 'MultiPoint'],
  heatmap: ['Point', 'MultiPoint']
};

export interface TranslatedStyleLayer {
  /** `<layer.id>:<style-layer.id>`, per the spec's id-namespacing merge rule. */
  id: string;
  styleLayerId: string;
  /** The MapLibre layer `type` this came from. */
  mapLibreType: string;
  kind: DeckLayerKind;
  sourceLayer?: string;
  geometryTypes: string[];
  /** Compiled `filter`, evaluated by us rather than by MapLibre. */
  filter: ((f: FeatureLike, zoom: number) => boolean) | null;
  /** Inclusive. */
  minzoom: number;
  /** Exclusive, matching MapLibre style-layer semantics. */
  maxzoom: number;
  /** `layout.visibility` combined with the Layer Object's `visible`. */
  visible: boolean;
  /** Any prop depends on `["zoom"]`, so deck layers must be rebuilt on move. */
  zoomDependent: boolean;
  /** The `filter` reads `["zoom"]`, so the selected feature set changes with zoom. */
  filterZoomDependent: boolean;
  /**
   * Some prop is zoom-dependent *and* feature-dependent, so it must be a
   * deck.gl accessor re-bound (and its GPU attribute regenerated) whenever the
   * zoom bucket changes. This — not plain zoom dependence — is the expensive
   * case, and the reason attribute-affecting zoom is quantised.
   */
  attributeZoomDependent: boolean;
  /** Static props that never change. */
  staticProps: Record<string, unknown>;
  /** Props whose value is a `PropValue`; resolved by `materialize`. */
  dynamicProps: Record<string, PropValue>;
  /** deck.gl layer extensions this translation needs. */
  needs: Array<'path-style' | 'collision'>;
  /** Options for those extensions (dash lengths, collision priority). */
  extensionProps: Record<string, unknown>;
  diagnostics: Diagnostic[];
}

/**
 * Collapse the camera dependency: bind `zoom`, and emit each dynamic prop as
 * a deck.gl constant (when it does not vary per feature) or an accessor.
 *
 * Two zooms, deliberately:
 *
 * - a prop that does not vary per feature becomes a deck.gl *constant*, which
 *   costs a uniform write and nothing else, so it is bound to the live
 *   `zoom` and follows the camera every frame;
 * - a prop that varies per feature becomes an *accessor*, whose output lands
 *   in a GPU attribute that must be regenerated for every feature when it
 *   changes. Those are bound to `attributeZoom` — the quantised zoom — and
 *   `updateTriggers` (see `attributeTriggers`) is keyed on the same value, so
 *   the attribute is rebuilt once per zoom bucket instead of once per frame.
 */
export function materialize(
  t: TranslatedStyleLayer,
  zoom: number,
  attributeZoom: number = zoom
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...t.staticProps, ...t.extensionProps };
  for (const [name, pv] of Object.entries(t.dynamicProps)) {
    out[name] = pv.featureDependent
      ? (f: FeatureLike) => pv.eval(f, attributeZoom)
      : pv.eval(null, zoom);
  }
  return out;
}

/**
 * `updateTriggers` for exactly the accessors whose value moves with zoom.
 *
 * deck.gl never re-runs an accessor because the function identity changed — it
 * re-runs it when `data` changes or when the matching `updateTriggers` entry
 * changes. With a stable `data` array (which is what keeps polygon
 * tessellation off the zoom path) these triggers are the only thing that
 * refreshes zoom-and-feature-dependent paint, and they are deliberately keyed
 * on the quantised zoom so one attribute upload covers a whole bucket.
 */
export function attributeTriggers(
  t: TranslatedStyleLayer,
  attributeZoom: number
): Record<string, unknown> | undefined {
  let triggers: Record<string, unknown> | undefined;
  for (const [name, pv] of Object.entries(t.dynamicProps)) {
    if (!pv.zoomDependent || !pv.featureDependent) continue;
    (triggers ??= {})[name] = attributeZoom;
  }
  return triggers;
}

/** Is this style layer drawn at `zoom`? (minzoom inclusive, maxzoom exclusive.) */
export function activeAtZoom(t: TranslatedStyleLayer, zoom: number): boolean {
  return t.visible && zoom >= t.minzoom && zoom < t.maxzoom;
}

/* ------------------------------------------------------------------ *
 * Per-type paint translation
 * ------------------------------------------------------------------ */

export interface TranslateOptions {
  /** `<layer.id>` for id namespacing. */
  layerId: string;
  /** The Layer Object's `opacity`, folded into every alpha channel. */
  opacity?: number;
  /** The Layer Object's `visible`. */
  visible?: boolean;
  /** `maplibre:paint-overrides`, merged after opacity per the extension. */
  paintOverrides?: Record<string, unknown>;
}

/**
 * Paint and layout properties that MapLibre honours and this translation
 * cannot express at all. Keyed by property name; the value is the reason.
 * This table is the machine-readable half of the README's loss table.
 */
export const DROPPED_PROPERTIES: Record<string, string> = {
  'fill-pattern': 'needs a sprite atlas; deck.gl SolidPolygonLayer has no pattern fill',
  'fill-translate': 'screen-space offset of drawn geometry has no deck.gl prop',
  'fill-translate-anchor': 'see fill-translate',
  'fill-sort-key': 'deck.gl draws in data order; no per-feature sort key',
  'line-pattern': 'needs a sprite atlas',
  'line-gradient': 'per-vertex gradient along a line needs line-progress, which deck.gl does not provide',
  'line-blur': 'no blur on deck.gl PathLayer',
  'line-translate': 'screen-space offset has no deck.gl prop',
  'line-translate-anchor': 'see line-translate',
  'line-gap-width': 'casing lines would need a second PathLayer at a computed offset',
  'line-miter-limit': 'deck.gl PathLayer miters unconditionally',
  'line-round-limit': 'see line-miter-limit',
  'line-sort-key': 'deck.gl draws in data order',
  'circle-blur': 'no blur on deck.gl ScatterplotLayer',
  'circle-translate': 'screen-space offset has no deck.gl prop',
  'circle-translate-anchor': 'see circle-translate',
  'circle-pitch-scale': 'deck.gl circles are always viewport-aligned and pitch-scaled',
  'circle-pitch-alignment': 'see circle-pitch-scale',
  'circle-sort-key': 'deck.gl draws in data order',
  'icon-image': 'sprite atlases are not loaded; icon symbols are not drawn',
  'icon-size': 'see icon-image',
  'icon-color': 'see icon-image',
  'icon-halo-color': 'see icon-image',
  'icon-halo-width': 'see icon-image',
  'icon-rotate': 'see icon-image',
  'icon-anchor': 'see icon-image',
  'icon-offset': 'see icon-image',
  'text-halo-blur': 'deck.gl SDF outlines have no separate blur term',
  'text-letter-spacing': 'no tracking control on deck.gl TextLayer',
  'text-writing-mode': 'deck.gl TextLayer lays out left-to-right only',
  'text-rotation-alignment': 'deck.gl TextLayer billboards; alignment cannot be pinned to the map',
  'text-pitch-alignment': 'see text-rotation-alignment',
  'text-keep-upright': 'only relevant to line placement, which is dropped',
  'text-optional': 'icon/text pairing does not exist here',
  'text-translate': 'screen-space offset is expressible only via pixelOffset, already used by text-offset',
  'text-variable-anchor': 'deck.gl has one anchor per layer',
  'text-radial-offset': 'see text-variable-anchor',
  'symbol-sort-key': 'deck.gl draws in data order',
  'symbol-z-order': 'deck.gl draws in data order',
  'symbol-spacing': 'only relevant to line placement, which is dropped',
  'symbol-avoid-edges': 'no equivalent in the deck.gl CollisionFilterExtension',
  'fill-extrusion-base': 'deck.gl extrudes from z=0; a non-zero base cannot be expressed',
  'fill-extrusion-vertical-gradient': 'deck.gl shades extrusion faces with a fixed material',
  'fill-extrusion-pattern': 'needs a sprite atlas',
  'fill-extrusion-translate': 'screen-space offset has no deck.gl prop',
  'fill-antialias': 'deck.gl always antialiases polygon edges'
};

export function translateStyleLayer(
  styleLayer: MapLibreStyleLayer,
  opts: TranslateOptions
): TranslatedStyleLayer {
  const diagnostics: Diagnostic[] = [];
  const scope = `${opts.layerId}/${styleLayer.id}`;
  const paint: Record<string, unknown> = { ...(styleLayer.paint ?? {}), ...(opts.paintOverrides ?? {}) };
  const layout: Record<string, unknown> = styleLayer.layout ?? {};
  const layerOpacity = opts.opacity ?? 1;
  /** A `*-opacity` set in paint-overrides replaces, rather than compounds. */
  const overridden = new Set(Object.keys(opts.paintOverrides ?? {}));

  const warn = (kind: Diagnostic['kind'], construct: string, message: string): void => {
    if (diagnostics.some((d) => d.construct === construct && d.kind === kind)) return;
    diagnostics.push({ scope, kind, construct, message });
  };
  const exprSink = (construct: string) => (operator: string, detail: string) =>
    warn('approximated', `${construct}:${operator}`, `${operator} in ${construct}: ${detail}`);

  /* Report any paint/layout property we are knowingly discarding. */
  for (const key of [...Object.keys(paint), ...Object.keys(layout)]) {
    const reason = DROPPED_PROPERTIES[key];
    if (reason) warn('approximated', key, reason);
  }

  const num = (key: string, fallback: number, src = paint): PropValue<number> => {
    if (!(key in src)) return constant(fallback);
    return prop(compile(src[key], exprSink(key)), fallback, (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    });
  };

  const str = (key: string, fallback: string, src = layout): PropValue<string> => {
    if (!(key in src)) return constant(fallback);
    return prop(compile(src[key], exprSink(key)), fallback, (v) => String(v));
  };

  /**
   * MapLibre applies `*-color` and `*-opacity` separately; deck.gl has one
   * RGBA accessor. Fold them, together with the Layer Object's `opacity`.
   */
  const color = (
    colorKey: string,
    opacityKey: string,
    fallbackColor: string,
    fallbackOpacity = 1
  ): PropValue<Rgba> => {
    const cRaw = colorKey in paint ? paint[colorKey] : fallbackColor;
    const oRaw = opacityKey in paint ? paint[opacityKey] : fallbackOpacity;
    const c = compile(cRaw, exprSink(colorKey));
    const o = compile(oRaw, exprSink(opacityKey));
    const extra = overridden.has(opacityKey) ? 1 : layerOpacity;
    if (extra !== 1) {
      warn(
        'approximated',
        'opacity',
        `Layer opacity ${layerOpacity} folded into the alpha channel of ${colorKey}; ` +
          'MapLibre applies *-opacity to the composited layer, so overlapping ' +
          'features from the same layer will show through each other here.'
      );
    }
    return {
      zoomDependent: c.zoomDependent || o.zoomDependent,
      featureDependent: c.featureDependent || o.featureDependent,
      eval: (f, z) => {
        const parsed = parseColor(c.eval(f, z)) ?? parseColor(fallbackColor) ?? [0, 0, 0, 255];
        const a = Number(o.eval(f, z));
        const alpha = Number.isFinite(a) ? a : fallbackOpacity;
        return [parsed[0], parsed[1], parsed[2], Math.round(parsed[3] * alpha * extra)] as Rgba;
      }
    };
  };

  /* --- filter: we evaluate it ourselves, which is the faithful path --- */
  let filter: TranslatedStyleLayer['filter'] = null;
  let filterZoomDependent = false;
  if (styleLayer.filter !== undefined) {
    const c = compile(styleLayer.filter, exprSink('filter'));
    filterZoomDependent = c.zoomDependent;
    filter = (f, z) => c.eval(f, z) === true || !!c.eval(f, z);
  }

  const base = {
    id: `${opts.layerId}:${styleLayer.id}`,
    styleLayerId: styleLayer.id,
    mapLibreType: styleLayer.type,
    sourceLayer: styleLayer['source-layer'],
    geometryTypes: GEOMETRY_FOR_TYPE[styleLayer.type] ?? [],
    filter,
    minzoom: styleLayer.minzoom ?? 0,
    maxzoom: styleLayer.maxzoom ?? 24,
    visible: (opts.visible ?? true) && layout.visibility !== 'none',
    diagnostics
  };

  const dynamicProps: Record<string, PropValue> = {};
  const staticProps: Record<string, unknown> = {};
  const needs: TranslatedStyleLayer['needs'] = [];
  const extensionProps: Record<string, unknown> = {};
  let kind: DeckLayerKind = 'geojson';

  switch (styleLayer.type) {
    /* ---------------------------------------------------------- fill */
    case 'fill': {
      Object.assign(staticProps, {
        filled: true,
        extruded: false,
        lineWidthUnits: 'pixels',
        lineWidthMinPixels: 1
      });
      dynamicProps.getFillColor = color('fill-color', 'fill-opacity', '#000000');
      if ('fill-outline-color' in paint) {
        staticProps.stroked = true;
        staticProps.getLineWidth = 1;
        dynamicProps.getLineColor = color('fill-outline-color', 'fill-opacity', '#000000');
        warn(
          'approximated',
          'fill-outline-color',
          'drawn as a 1px antialiased stroke; MapLibre draws a hairline that ' +
            'does not scale and is not antialiased the same way'
        );
      } else {
        staticProps.stroked = false;
      }
      break;
    }

    /* ---------------------------------------------------------- line */
    case 'line': {
      Object.assign(staticProps, {
        stroked: true,
        filled: false,
        lineWidthUnits: 'pixels',
        lineWidthMinPixels: 0,
        lineCapRounded: layout['line-cap'] === 'round',
        lineJointRounded: layout['line-join'] === 'round',
        // Needed so the polygon-stroke sublayer also honours pixel widths.
        lineBillboard: false
      });
      if (layout['line-cap'] === 'square') {
        warn('approximated', 'line-cap', "'square' caps render as butt caps; deck.gl PathLayer has round or butt only");
      }
      if (layout['line-join'] === 'bevel') {
        warn('approximated', 'line-join', "'bevel' joins render as miter joins");
      }
      dynamicProps.getLineColor = color('line-color', 'line-opacity', '#000000');
      const width = num('line-width', 1);
      dynamicProps.getLineWidth = width;

      if ('line-offset' in paint) {
        needs.push('path-style');
        extensionProps.offset = 0.5;
        const offsetPv = num('line-offset', 0);
        dynamicProps.getOffset = {
          zoomDependent: offsetPv.zoomDependent || width.zoomDependent,
          featureDependent: offsetPv.featureDependent || width.featureDependent,
          eval: (f, z) => {
            const w = width.eval(f, z) || 1;
            return offsetPv.eval(f, z) / w;
          }
        } as PropValue;
        warn(
          'approximated',
          'line-offset',
          'mapped to PathStyleExtension `getOffset`, which is a multiple of ' +
            'line width rather than pixels, and applies to LineStrings only (not polygon rings)'
        );
      }

      if ('line-dasharray' in paint) {
        needs.push('path-style');
        extensionProps.dash = true;
        extensionProps.dashJustified = true;
        const dashC = compile(paint['line-dasharray'], exprSink('line-dasharray'));
        dynamicProps.getDashArray = {
          zoomDependent: dashC.zoomDependent || width.zoomDependent,
          featureDependent: dashC.featureDependent || width.featureDependent,
          eval: (f, z) => {
            const d = dashC.eval(f, z) as number[] | undefined;
            const w = width.eval(f, z) || 1;
            if (!Array.isArray(d) || d.length < 2) return [0, 0];
            // MapLibre dash units are multiples of line width; deck.gl's are
            // the layer's width units (pixels here), so scale by the width.
            return [d[0]! * w, d[1]! * w];
          }
        } as PropValue;
        warn(
          'approximated',
          'line-dasharray',
          'PathStyleExtension dashes LineStrings only; polygon rings stroked ' +
            'by this layer stay solid. Patterns longer than one dash+gap pair are truncated.'
        );
      }
      break;
    }

    /* -------------------------------------------------------- circle */
    case 'circle': {
      const strokeWidth = num('circle-stroke-width', 0);
      Object.assign(staticProps, {
        pointType: 'circle',
        filled: true,
        stroked: true,
        pointRadiusUnits: 'pixels',
        pointRadiusMinPixels: 0,
        lineWidthUnits: 'pixels',
        lineWidthMinPixels: 0
      });
      dynamicProps.getFillColor = color('circle-color', 'circle-opacity', '#000000');
      dynamicProps.getPointRadius = num('circle-radius', 5);
      dynamicProps.getLineColor = color('circle-stroke-color', 'circle-stroke-opacity', '#000000');
      dynamicProps.getLineWidth = strokeWidth;
      warn(
        'loaded',
        'circle-radius',
        'MapLibre circle-radius is the radius in screen pixels; mapped to ' +
          "pointRadiusUnits:'pixels'. Identical at pitch 0; deck.gl does not " +
          'apply circle-pitch-scale, so tilted views differ.'
      );
      break;
    }

    /* -------------------------------------------------- fill-extrusion */
    case 'fill-extrusion': {
      Object.assign(staticProps, {
        filled: true,
        stroked: false,
        extruded: true,
        wireframe: false,
        material: { ambient: 0.35, diffuse: 0.6, shininess: 32, specularColor: [30, 30, 30] }
      });
      dynamicProps.getFillColor = color('fill-extrusion-color', 'fill-extrusion-opacity', '#000000');
      dynamicProps.getElevation = num('fill-extrusion-height', 0);
      if ('fill-extrusion-base' in paint) {
        warn(
          'approximated',
          'fill-extrusion-base',
          'deck.gl extrudes from the ground plane; the base offset is lost, so ' +
            'floating volumes sit on the ground instead'
        );
      }
      break;
    }

    /* -------------------------------------------------------- symbol */
    case 'symbol': {
      if (!('text-field' in layout)) {
        kind = 'unsupported';
        warn(
          'skipped',
          'symbol',
          'symbol layer with no text-field (icon-only) is not drawn: deck.gl ' +
            'has no sprite-atlas loader in this implementation'
        );
        break;
      }
      if ('icon-image' in layout) {
        warn('approximated', 'icon-image', 'the text half of this symbol layer is drawn; the icon half is not');
      }
      if (layout['symbol-placement'] === 'line' || layout['symbol-placement'] === 'line-center') {
        warn(
          'approximated',
          'symbol-placement',
          "'line' placement drawn as point labels at each geometry's first " +
            'coordinate; deck.gl TextLayer cannot flow text along a path'
        );
      }
      kind = 'text';

      const size = num('text-size', 16, layout);
      Object.assign(staticProps, {
        sizeUnits: 'pixels',
        billboard: true,
        fontFamily: mapFontStack(layout['text-font'], (m) => warn('approximated', 'text-font', m)),
        fontSettings: { sdf: true, radius: 12, cutoff: 0.25 },
        characterSet: 'auto',
        wordBreak: 'break-word'
      });
      dynamicProps.getText = textFieldAccessor(layout, exprSink('text-field'), (m) =>
        warn('approximated', 'text-field', m)
      );
      dynamicProps.getSize = size;
      dynamicProps.getColor = color('text-color', 'text-opacity', '#000000');

      if ('text-halo-width' in paint) {
        const halo = num('text-halo-width', 0);
        staticProps.outlineColor = (parseColor(paint['text-halo-color']) ?? [255, 255, 255, 255]) as Rgba;
        dynamicProps.outlineWidth = {
          zoomDependent: halo.zoomDependent || size.zoomDependent,
          featureDependent: false,
          // deck.gl outlineWidth is relative to the SDF radius, not pixels.
          eval: (f, z) => Math.min(1, (halo.eval(f, z) * 2) / (size.eval(f, z) || 16))
        } as PropValue;
        warn(
          'approximated',
          'text-halo-width',
          'MapLibre halo width is in pixels; deck.gl outlineWidth is relative ' +
            'to the SDF radius, so the halo is scaled by an approximation (2*halo/size)'
        );
      }

      const anchor = String(layout['text-anchor'] ?? 'center');
      staticProps.getTextAnchor = anchorToDeck(anchor);
      staticProps.getAlignmentBaseline = baselineToDeck(anchor);
      if ('text-offset' in layout) {
        const offC = compile(layout['text-offset'], exprSink('text-offset'));
        dynamicProps.getPixelOffset = {
          zoomDependent: offC.zoomDependent || size.zoomDependent,
          featureDependent: offC.featureDependent,
          eval: (f, z) => {
            const o = offC.eval(f, z) as number[] | undefined;
            const s = size.eval(f, z) || 16;
            return Array.isArray(o) ? [(o[0] ?? 0) * s, (o[1] ?? 0) * s] : [0, 0];
          }
        } as PropValue;
      }
      if ('text-max-width' in layout) {
        const mw = Number(layout['text-max-width']);
        if (Number.isFinite(mw)) {
          staticProps.maxWidth = mw;
          warn(
            'approximated',
            'text-max-width',
            'deck.gl maxWidth is in the same em-like units but wraps on a ' +
              'different algorithm, so line breaks will not match'
          );
        }
      }
      if (layout['text-transform'] === 'uppercase' || layout['text-transform'] === 'lowercase') {
        const inner = dynamicProps.getText as PropValue<string>;
        const up = layout['text-transform'] === 'uppercase';
        dynamicProps.getText = {
          ...inner,
          eval: (f, z) => {
            const t = String(inner.eval(f, z) ?? '');
            return up ? t.toUpperCase() : t.toLowerCase();
          }
        } as PropValue;
      }
      if (layout['text-allow-overlap'] === true || layout['icon-allow-overlap'] === true) {
        // No collision filtering wanted: this is deck.gl's default.
      } else {
        needs.push('collision');
        extensionProps.collisionEnabled = true;
        extensionProps.collisionTestProps = { sizeScale: 1 };
        warn(
          'approximated',
          'text-allow-overlap',
          'label collision uses CollisionFilterExtension, a screen-space ' +
            'occlusion test that drops whole labels. MapLibre collides on glyph ' +
            'boxes with text-padding and variable anchors, so which labels survive will differ.'
        );
      }
      break;
    }

    /* ------------------------------------------------------- heatmap */
    case 'heatmap': {
      kind = 'heatmap';
      dynamicProps.getWeight = num('heatmap-weight', 1);
      const radius = num('heatmap-radius', 30);
      dynamicProps.radiusPixels = radius;
      dynamicProps.intensity = num('heatmap-intensity', 1);
      staticProps.colorRange = sampleHeatmapColors(paint['heatmap-color'], exprSink('heatmap-color'));
      staticProps.opacity = layerOpacity * Number(paint['heatmap-opacity'] ?? 1);
      staticProps.aggregation = 'SUM';
      warn(
        'approximated',
        'heatmap-color',
        'MapLibre ramps colour continuously over heatmap-density; deck.gl ' +
          'HeatmapLayer takes a fixed colorRange, so the ramp is sampled at 6 ' +
          'stops and the kernel shape differs'
      );
      break;
    }

    /* -------------------------------------------- not a data portrayal */
    case 'raster':
    case 'hillshade':
    case 'background': {
      kind = 'unsupported';
      warn(
        'skipped',
        styleLayer.type,
        `a '${styleLayer.type}' style layer cannot portray a data source; skipped`
      );
      break;
    }

    default: {
      kind = 'unsupported';
      warn('skipped', styleLayer.type, `unknown MapLibre style layer type '${styleLayer.type}'`);
    }
  }

  const zoomDependent =
    filterZoomDependent || Object.values(dynamicProps).some((p) => p.zoomDependent);
  const attributeZoomDependent =
    filterZoomDependent ||
    Object.values(dynamicProps).some((p) => p.zoomDependent && p.featureDependent);

  return {
    ...base,
    kind,
    staticProps,
    dynamicProps,
    needs,
    extensionProps,
    zoomDependent,
    filterZoomDependent,
    attributeZoomDependent
  };
}

/* ------------------------------------------------------------------ *
 * Symbol helpers
 * ------------------------------------------------------------------ */

/**
 * MapLibre resolves `text-font` against a glyph server (`glyphs`); deck.gl
 * rasterises a browser font by family name. We map the common stack names
 * onto generic families and record the substitution.
 */
export function mapFontStack(stack: unknown, warn: (m: string) => void): string {
  const names = Array.isArray(stack) ? stack.map(String) : typeof stack === 'string' ? [stack] : [];
  if (names.length === 0) return 'sans-serif';
  const first = names[0]!.toLowerCase();
  let family = 'sans-serif';
  if (first.includes('serif') && !first.includes('sans')) family = 'serif';
  else if (first.includes('mono')) family = 'monospace';
  const weight = /bold|black|heavy/.test(first) ? ' bold' : '';
  const italic = /italic|oblique/.test(first) ? ' italic' : '';
  warn(
    `text-font ${JSON.stringify(names)} is resolved by MapLibre against the style's ` +
      `glyphs template; deck.gl rasterises a local font instead, so '${family}${weight}${italic}' is substituted`
  );
  return family;
}

/** `text-field` may be a string, a `{{token}}` template, or an expression. */
export function textFieldAccessor(
  layout: Record<string, unknown>,
  sink: (op: string, detail: string) => void,
  warn: (m: string) => void
): PropValue<string> {
  const field = layout['text-field'];
  if (typeof field === 'string' && field.includes('{')) {
    warn('`{token}` text-field template expanded client-side');
    return {
      zoomDependent: false,
      featureDependent: true,
      eval: (f) => field.replace(/\{([^}]+)\}/g, (_m, k: string) => String(f?.properties?.[k] ?? ''))
    };
  }
  const c = compile(field, sink);
  return prop(c, '', (v) => (v === null || v === undefined ? '' : String(v)));
}

export function anchorToDeck(anchor: string): 'start' | 'middle' | 'end' {
  if (anchor.includes('left')) return 'start';
  if (anchor.includes('right')) return 'end';
  return 'middle';
}

export function baselineToDeck(anchor: string): 'top' | 'center' | 'bottom' {
  if (anchor.includes('top')) return 'top';
  if (anchor.includes('bottom')) return 'bottom';
  return 'center';
}

/**
 * `heatmap-color` is an `interpolate` over `["heatmap-density"]` in 0..1.
 * deck.gl's HeatmapLayer wants a fixed list of colours, so we sample it.
 */
export function sampleHeatmapColors(
  expr: unknown,
  sink: (op: string, detail: string) => void
): Rgba[] {
  const fallback: Rgba[] = [
    [255, 255, 178, 25],
    [254, 217, 118, 85],
    [254, 178, 76, 127],
    [253, 141, 60, 170],
    [240, 59, 32, 212],
    [189, 0, 38, 255]
  ];
  if (!Array.isArray(expr)) return fallback;
  // Replace ["heatmap-density"] with the sample point and evaluate.
  const samples: Rgba[] = [];
  for (let i = 0; i < 6; i++) {
    const t = i / 5;
    const substituted = substitute(expr, 'heatmap-density', t);
    const c = compile(substituted, sink);
    const v = parseColor(c.eval(null, 0));
    if (!v) return fallback;
    samples.push(v);
  }
  return samples;
}

function substitute(expr: unknown, operator: string, value: number): unknown {
  if (!Array.isArray(expr)) return expr;
  if (expr.length === 1 && expr[0] === operator) return value;
  return expr.map((e) => substitute(e, operator, value));
}
