import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import GeoJSON from 'ol/format/GeoJSON.js';
import type { GeojsonSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';

/** `geojson` source, inline `data` or `href` -> `ol/source/Vector` + `ol/format/GeoJSON`. */
export function buildGeojsonSource(source: GeojsonSource, ctx: SourceBuildContext): SourceBuildResult {
  const warnings: string[] = [];
  const format = new GeoJSON();
  const readOptions = { dataProjection: 'EPSG:4326', featureProjection: ctx.projection };

  // With a `url`, OL's own XHR feature loader calls `format.readFeatures`
  // with `featureProjection` set to the map's projection and
  // `dataProjection` defaulting to the format's own (EPSG:4326 for
  // GeoJSON, per the GeoJSON spec) — no options needed here. Inline
  // `data` has no loader, so we read it directly with the same mapping.
  const vectorSource = source.data
    ? new VectorSource({ features: format.readFeatures(source.data, readOptions) })
    : new VectorSource({ url: source.href, format });

  const layer = new VectorLayer({ source: vectorSource });
  return { layer, isData: true, warnings };
}
