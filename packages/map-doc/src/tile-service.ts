// tiles.portolan-sdi.org as a *delivery* for layers whose data is already in
// a Portolan catalog.
//
// The service pre-renders many catalogs' collections and serves them as
// TileJSON + XYZ, which is faster than range-reading the PMTiles archive (or,
// for a Zarr raster, is the only way a browser can see it at all). Its root
// index lists catalogs with the source STAC catalog URL as the join key, so a
// client that knows a collection's root catalog can ask "is there a faster way
// to get this?" without the publisher having said anything.
//
// SPEC NOTE, and a real finding: the Cloud-Native Map document has no concept
// of "the same layer, delivered two ways". A Layer Object has exactly one
// `source`. So this client resolves the choice at *add* time and writes the
// chosen delivery into `source`, keeping `provenance.href` on the STAC
// collection and recording the archive it came from in `provenance.asset`.
// A reader who cannot reach the tile service is then stuck — which is exactly
// the gap worth reporting.

export interface TileServiceCatalog {
  id: string;
  index: string;
  page?: string;
  tilesets?: number;
  title?: string;
}

export interface Tileset {
  id: string;
  kind: string;
  collection_id: string;
  source_url?: string;
  tilejson_url?: string;
  tiles_url?: string;
  layers?: string[];
  default_layers?: string[];
  minzoom?: number;
  maxzoom?: number;
  bounds?: number[];
  attribution?: string;
  license?: string;
  title?: string;
  status?: string;
}

export interface HostedStyle {
  id: string;
  collection_path?: string;
  is_default?: boolean;
  url: string;
  source_url?: string;
  tileset_ids?: string[];
  title?: string;
  result?: string;
}

export interface RasterSet {
  id: string;
  kind?: string;
  presets?: string[];
  tilejson_url?: string;
  tiles_url?: string;
  bounds?: number[];
  title?: string;
}

export interface CatalogIndexDoc {
  catalog_url?: string;
  ogc_url?: string;
  wmts_url?: string;
  browser_url?: string;
  title?: string;
  tilesets?: Tileset[];
  styles?: HostedStyle[];
  rasters?: RasterSet[];
}

export const TILE_SERVICE_ROOT = 'https://tiles.portolan-sdi.org';
export const TILE_SERVICE_INDEX = `${TILE_SERVICE_ROOT}/index.json`;

type Fetcher = (url: string) => Promise<Response>;

/** Compare two catalog URLs ignoring scheme, trailing slash and `index`/`catalog.json`. */
export function sameCatalog(a: string | undefined, b: string | undefined): boolean {
  const norm = (url: string | undefined): string => {
    if (!url) return '';
    try {
      const u = new URL(url);
      const path = u.pathname.replace(/\/(catalog|collection)\.json$/i, '/').replace(/\/+$/, '/');
      return `${u.host}${path}`.toLowerCase();
    } catch {
      return url.toLowerCase();
    }
  };
  const left = norm(a);
  return left !== '' && left === norm(b);
}

export interface TileServiceMatch {
  catalog: TileServiceCatalog;
  index: CatalogIndexDoc;
  tileset?: Tileset;
  styles: HostedStyle[];
  rasters: RasterSet[];
}

/** A cached, lazily loaded view of the tile service. */
export class TileService {
  private readonly fetcher: Fetcher;
  private readonly root: string;
  private catalogs: TileServiceCatalog[] | null = null;
  private loading: Promise<TileServiceCatalog[]> | null = null;
  private readonly indexes = new Map<string, Promise<CatalogIndexDoc>>();
  /** catalog_url (normalised) -> catalog id, filled as indexes are read. */
  private readonly byCatalogUrl = new Map<string, string>();

  constructor(options: { fetch?: Fetcher; root?: string } = {}) {
    this.fetcher = options.fetch ?? ((url) => fetch(url));
    this.root = options.root ?? TILE_SERVICE_ROOT;
  }

  async listCatalogs(): Promise<TileServiceCatalog[]> {
    if (this.catalogs) return this.catalogs;
    this.loading ??= (async () => {
      const response = await this.fetcher(`${this.root}/index.json`);
      if (!response.ok) throw new Error(`tile service index: HTTP ${response.status}`);
      const body = (await response.json()) as { catalogs?: TileServiceCatalog[] };
      this.catalogs = Array.isArray(body.catalogs) ? body.catalogs : [];
      return this.catalogs;
    })();
    return this.loading;
  }

  async catalogIndex(id: string): Promise<CatalogIndexDoc> {
    const existing = this.indexes.get(id);
    if (existing) return existing;
    const promise = (async () => {
      const response = await this.fetcher(`${this.root}/catalogs/${encodeURIComponent(id)}/index.json`);
      if (!response.ok) throw new Error(`tile service catalog ${id}: HTTP ${response.status}`);
      return (await response.json()) as CatalogIndexDoc;
    })();
    this.indexes.set(id, promise);
    return promise;
  }

  /**
   * Find what the tile service has for a STAC collection.
   *
   * `catalogUrl` is the collection's ROOT catalog URL (its `rel: "root"`
   * link): that is what the service's `catalog_url` holds. Matching needs the
   * per-catalog index, so this walks candidates whose `id` looks plausible
   * first and only then falls back to a bounded scan.
   */
  async match(catalogUrl: string, collectionId?: string): Promise<TileServiceMatch | null> {
    const catalogs = await this.listCatalogs();
    const cached = this.byCatalogUrl.get(catalogUrl);
    const ordered = cached
      ? catalogs.filter((c) => c.id === cached)
      : [...catalogs].sort((a, b) => score(b, catalogUrl) - score(a, catalogUrl));

    // Only the best-scoring handful are probed: 135 catalog indexes is not a
    // thing to fetch on the path to one layer.
    for (const catalog of ordered.slice(0, cached ? 1 : 4)) {
      let index: CatalogIndexDoc;
      try {
        index = await this.catalogIndex(catalog.id);
      } catch {
        continue;
      }
      if (!sameCatalog(index.catalog_url, catalogUrl)) continue;
      this.byCatalogUrl.set(catalogUrl, catalog.id);
      const tilesets = index.tilesets ?? [];
      const tileset = collectionId ? tilesets.find((t) => t.collection_id === collectionId) : undefined;
      const styles = (index.styles ?? []).filter((s) => !collectionId || s.collection_path === collectionId);
      const rasters = (index.rasters ?? []).filter((r) => !collectionId || r.id.endsWith(`/${collectionId}`) || r.id === collectionId);
      return { catalog, index, ...(tileset ? { tileset } : {}), styles, rasters };
    }
    return null;
  }
}

/** How likely a catalog entry is to be the one for this URL, from its id alone. */
function score(catalog: TileServiceCatalog, catalogUrl: string): number {
  const url = catalogUrl.toLowerCase();
  const id = catalog.id.toLowerCase();
  if (url.includes(`/${id}/`) || url.includes(`/${id}.`)) return 100;
  if (url.includes(id)) return 50;
  return 0;
}

/** Substitute a raster preset into a `{preset}` template. */
export function withPreset(template: string, preset: string): string {
  return template.replace(/\{preset\}/g, preset);
}

/**
 * Whether a bounds array looks like projected metres rather than degrees.
 * The service's raster index — and even its raster TileJSON — can carry Web
 * Mercator metres (AGEA's do), which would otherwise be written into a
 * document that says bboxes are WGS 84.
 */
export function looksProjected(bounds: readonly number[] | undefined): boolean {
  if (!bounds || bounds.length < 4) return false;
  return bounds.some((n) => Math.abs(n) > 180.0001);
}

const R = 6378137;

/** Web Mercator metres to WGS 84 degrees, for a bounds array. */
export function mercatorToWgs84(bounds: readonly number[]): [number, number, number, number] {
  const lon = (x: number): number => (x / R) * (180 / Math.PI);
  const lat = (y: number): number => (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * (180 / Math.PI);
  const [w, s, e, n] = bounds as [number, number, number, number];
  return [lon(w), lat(s), lon(e), lat(n)];
}

/** Bounds as WGS 84 degrees, reprojecting when they are clearly metres. */
export function boundsAsWgs84(bounds: readonly number[] | undefined): [number, number, number, number] | undefined {
  if (!bounds || bounds.length < 4) return undefined;
  const box = looksProjected(bounds) ? mercatorToWgs84(bounds) : (bounds.slice(0, 4) as [number, number, number, number]);
  return box.every((n) => Number.isFinite(n)) ? box : undefined;
}
