import VectorLayer from 'ol/layer/Vector.js';
import VectorSource from 'ol/source/Vector.js';
import { bbox as bboxStrategy } from 'ol/loadingstrategy.js';
import { createLoader } from 'flatgeobuf/ol';
import type { FlatgeobufSource } from '../types.js';
import type { SourceBuildContext, SourceBuildResult } from './common.js';

/**
 * `flatgeobuf` source -> `ol/source/Vector`, loaded via flatgeobuf's own
 * `ol.createLoader()`. This uses FlatGeobuf's embedded packed R-tree spatial
 * index to serve HTTP range requests scoped to the current view extent
 * (`ol/loadingstrategy`'s `bbox` strategy) rather than reading the whole
 * file — the same cloud-native-friendly story as PMTiles/COG, but for
 * simple features.
 */
export function buildFlatgeobufSource(source: FlatgeobufSource, ctx: SourceBuildContext): SourceBuildResult {
  const warnings: string[] = [];
  const vectorSource = new VectorSource({ strategy: bboxStrategy });
  vectorSource.setLoader(
    createLoader(vectorSource, source.href, bboxStrategy, true, {
      dataProjection: 'EPSG:4326',
      featureProjection: ctx.projection,
    }),
  );
  const layer = new VectorLayer({ source: vectorSource });
  return { layer, isData: true, warnings };
}
