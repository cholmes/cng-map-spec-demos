// The maps the gallery ships with.
//
// Every URL here was checked with a HEAD request for a 200 and an
// `access-control-allow-origin: *`, because a map document that a browser
// cannot fetch is not a map. No API keys anywhere: a key in a `source.href`
// would make the document unshareable, which is the whole point of the format.

import type { MapDocument } from '@cng-map-remix/map-doc';

const STAMP = '2026-12-30T00:00:00Z';

const ALL_THE_PLACES = 'https://data.source.coop/portolan-mirrors/all-the-places';

export const SAMPLES: MapDocument[] = [
  {
    map_version: '0.1.0',
    type: 'Map',
    id: 'sample-store-locators',
    title: 'Every store locator on Earth',
    description:
      'One weekly All The Places run as vector tiles, drawn with the publisher\'s own stylesheet — a colour per category. Click a point to see what it is.\n\nThis is the plain case: a PMTiles archive, a `style.href` pointing at the catalog\'s stylesheet, and a `provenance` object so the map knows which dataset it uses.',
    license: 'CC0-1.0',
    attribution: 'Composed from the Portolan mirror of All The Places',
    created: STAMP,
    updated: STAMP,
    keywords: ['points of interest', 'retail', 'pmtiles'],
    view: { center: [-96, 38.5], zoom: 3.6 },
    basemap: {
      id: 'basemap',
      title: 'Portolan Light',
      source: { type: 'maplibre-style', href: 'https://tiles.portolan-sdi.org/basemaps/styles/portolan-light.json' },
      attribution: '© OpenStreetMap contributors · Protomaps',
    },
    layers: [
      {
        id: 'places',
        title: 'Brand locations',
        description: 'Branded locations scraped from store locators.',
        attribution: 'All The Places (alltheplaces.xyz), CC0 1.0',
        source: {
          type: 'pmtiles',
          href: `${ALL_THE_PLACES}/places/places.pmtiles`,
          data_type: 'vector',
          source_layers: ['places'],
        },
        style: { href: `${ALL_THE_PLACES}/places/styles/theme.json` },
        provenance: { href: `${ALL_THE_PLACES}/places/collection.json`, type: 'application/json', asset: 'pmtiles' },
        popup: { attributes: ['name', 'brand', 'theme', 'shop', 'amenity', 'addr_city', 'addr_country'] },
        bbox: [-180, -87.48, 180, 90],
        legend: {
          title: 'Category',
          entries: [
            { label: 'Food and drink', symbol: { type: 'circle', color: '#e4572e', radius: 5 } },
            { label: 'Fuel and charging', symbol: { type: 'circle', color: '#7b2d26', radius: 5 } },
            { label: 'Banks, ATMs, money', symbol: { type: 'circle', color: '#2e86ab', radius: 5 } },
            { label: 'Health and pharmacy', symbol: { type: 'circle', color: '#3bb273', radius: 5 } },
            { label: 'Everything else', symbol: { type: 'circle', color: '#9e9e9e', radius: 5 } },
          ],
        },
      },
    ],
    links: [
      { href: `${ALL_THE_PLACES}/places/collection.json`, rel: 'uses', type: 'application/json', title: 'All The Places: brand locations' },
    ],
  },

  {
    map_version: '0.1.0',
    type: 'Map',
    id: 'sample-us-counties',
    title: 'US counties, straight from a file',
    description:
      'A FlatGeobuf file read in the browser and drawn with an inline style — no tiles, no server, no catalog. The layer sits **above** the basemap labels, which is what `slot` is for.',
    license: 'CC-BY-4.0',
    created: STAMP,
    updated: STAMP,
    keywords: ['boundaries', 'flatgeobuf'],
    view: { center: [-98.5, 39.5], zoom: 3.4 },
    basemap: {
      id: 'basemap',
      title: 'Portolan Paper',
      source: { type: 'maplibre-style', href: 'https://tiles.portolan-sdi.org/basemaps/styles/portolan-paper.json' },
      attribution: '© OpenStreetMap contributors · Protomaps',
    },
    layers: [
      {
        id: 'counties',
        title: 'Counties',
        attribution: 'US Census Bureau via flatgeobuf.org',
        slot: 'above-labels',
        opacity: 0.85,
        source: { type: 'flatgeobuf', href: 'https://flatgeobuf.org/test/data/UScounties.fgb' },
        style: {
          layers: [
            { id: 'outline', type: 'line', paint: { 'line-color': '#1b3b6f', 'line-width': ['interpolate', ['linear'], ['zoom'], 3, 0.4, 8, 1.4] } },
            { id: 'label-halo', type: 'fill', paint: { 'fill-color': '#1b3b6f', 'fill-opacity': 0.06 } },
          ],
        },
        popup: { attributes: ['NAME', 'STATE_NAME', 'FIPS'] },
        bbox: [-179.15, 17.91, 179.78, 71.39],
        legend: { entries: [{ label: 'County boundary', symbol: { type: 'line', color: '#1b3b6f', width: 1.4 } }] },
      },
    ],
  },

  {
    map_version: '0.1.0',
    type: 'Map',
    id: 'sample-sentinel-cog',
    title: 'A Sentinel-2 scene, read by range request',
    description:
      'One Cloud-Optimized GeoTIFF from the AWS open-data bucket, in UTM zone 36N, reprojected on the GPU straight from object storage — no tiler, no server.\n\nThe scene is the display-ready true-colour image on purpose. The spec lets a `cog` source carry `rescale`, `colormap_name` and `bidx`, but calls them portrayal **hints**: a client that draws the file itself (rather than handing the parameters to a raster tiler) has nothing to do with them, so a single-band COG that needs a colour ramp shows as nothing at all.',
    license: 'CC-BY-4.0',
    created: STAMP,
    updated: STAMP,
    keywords: ['imagery', 'cog', 'sentinel-2'],
    view: { center: [33.52, 16.69], zoom: 9 },
    basemap: {
      id: 'basemap',
      title: 'Portolan Dark',
      source: { type: 'maplibre-style', href: 'https://tiles.portolan-sdi.org/basemaps/styles/portolan-dark.json' },
      attribution: '© OpenStreetMap contributors · Protomaps',
    },
    layers: [
      {
        id: 'tci',
        title: 'Sentinel-2 L2A, true colour',
        attribution: 'Contains modified Copernicus Sentinel data 2020',
        opacity: 0.95,
        source: {
          type: 'cog',
          href: 'https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/36/Q/WD/2020/7/S2A_36QWD_20200701_0_L2A/TCI.tif',
          nodata: 0,
        },
        bbox: [32.9997, 16.1899, 34.0323, 17.185],
        legend: {
          title: 'Sentinel-2, 1 July 2020',
          entries: [{ label: 'True colour (bands 4-3-2)', symbol: { type: 'fill', color: '#5b6b4a', outline: '#2f3b26' } }],
        },
      },
    ],
    links: [{ href: 'https://registry.opendata.aws/sentinel-2-l2a-cogs/', rel: 'uses', type: 'text/html', title: 'Sentinel-2 Cloud-Optimized GeoTIFFs' }],
  },

  {
    map_version: '0.1.0',
    type: 'Map',
    id: 'sample-italy-ortho',
    title: 'Italy from the air, two ways',
    description:
      'An exclusive group: the AGEA orthophoto mosaic (a Zarr store no browser can open, served as raster tiles by tiles.portolan-sdi.org) against plain OpenStreetMap raster tiles. Only one can be on at a time.\n\nThe address points above them come from the ANNCSU mirror, delivered as vector tiles by the same service.',
    license: 'CC-BY-4.0',
    created: STAMP,
    updated: STAMP,
    keywords: ['imagery', 'italy', 'addresses'],
    view: { center: [12.4964, 41.9028], zoom: 12 },
    extent: { bbox: [6.6, 35.4, 18.8, 47.2], minzoom: 4, maxzoom: 18 },
    basemap: {
      id: 'basemap',
      title: 'Portolan Light',
      source: { type: 'maplibre-style', href: 'https://tiles.portolan-sdi.org/basemaps/styles/portolan-light.json' },
      attribution: '© OpenStreetMap contributors · Protomaps',
    },
    groups: [{ id: 'imagery', title: 'Imagery', visibility_mode: 'exclusive' }],
    layers: [
      {
        id: 'osm-raster',
        title: 'OpenStreetMap tiles',
        group: 'imagery',
        visible: false,
        attribution: '© OpenStreetMap contributors',
        source: { type: 'xyz', href: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', format: 'png', min_tile_zoom: 0, max_tile_zoom: 19 },
      },
      {
        id: 'agea-ortho',
        title: 'AGEA orthophotos, 2022–2024',
        group: 'imagery',
        attribution: 'AGEA · served by tiles.portolan-sdi.org',
        opacity: 1,
        source: {
          type: 'tilejson',
          href: 'https://tiles.portolan-sdi.org/raster/agea-it-aerial-ortho/orthophoto-mosaic/natural/tilejson.json',
          data_type: 'raster',
        },
        provenance: { href: 'https://data.source.coop/portolan-mirrors/agea-it-aerial-ortho/catalog.json', type: 'application/json' },
        bbox: [6.58, 35.42, 18.62, 47.08],
      },
      {
        id: 'addresses',
        title: 'ANNCSU address points',
        slot: 'above-labels',
        attribution: 'Agenzia delle Entrate; Istat; anncsu-open; Geobeyond',
        minzoom: 12,
        source: {
          type: 'tilejson',
          href: 'https://tiles.portolan-sdi.org/vector/anncsu/indirizzi/tilejson.json',
          data_type: 'vector',
        },
        style: { href: 'https://tiles.portolan-sdi.org/styles/anncsu/indirizzi/style-indirizzi.json' },
        popup: { attributes: ['ODONIMO', 'CIVICO', 'ESPONENTE', 'NOME_COMUNE', 'CODICE_ISTAT'] },
        bbox: [6.7, 35.5, 18.66, 47.08],
        legend: { entries: [{ label: 'Address', symbol: { type: 'circle', color: '#0066cc', radius: 4 } }] },
      },
    ],
    links: [
      { href: 'https://data.source.coop/portolan-mirrors/agea-it-aerial-ortho/catalog.json', rel: 'uses', type: 'application/json', title: 'AGEA orthophotos' },
    ],
  },
];

export const SAMPLE_IDS = new Set(SAMPLES.map((s) => s.id as string));
