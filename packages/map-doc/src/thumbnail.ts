// Map thumbnails.
//
// The spec: `thumbnail` is "an absolute URL, a URL relative to the document,
// or a `data:image/...` URI (the only option for a map that has no hosted
// home). Data URIs SHOULD stay small (tens of kB)."
//
// A map made in a browser has no hosted home, so a data URI is the only option
// this client ever has. Everything here exists to keep it inside "tens of kB".

export interface ThumbnailOptions {
  /** Target width in CSS pixels. Height follows the source's aspect ratio. */
  width?: number;
  /** Height, when a fixed shape is wanted (gallery cards are 3:2). */
  height?: number;
  /** Encoder quality 0..1, lowered automatically until the result fits. */
  quality?: number;
  /** Largest acceptable data URI, in characters. */
  maxBytes?: number;
}

export const THUMBNAIL_WIDTH = 320;
export const THUMBNAIL_HEIGHT = 200;
export const THUMBNAIL_MAX_BYTES = 60_000;

/**
 * The shortest data URI a real map picture plausibly encodes to. A capture
 * taken from a detached or not-yet-rendered canvas is an almost-flat field of
 * one colour, and flat fields compress to a few hundred bytes; a map with
 * tiles on it never does. Anything under this is treated as a failed capture.
 */
export const THUMBNAIL_MIN_BYTES = 2_000;

/** The smallest canvas worth reading: below this the map cannot be on it. */
const MIN_SOURCE_SIZE = 32;

const MIME_ORDER = ['image/webp', 'image/jpeg'];

/**
 * Downscale a canvas to a small data URI, trying WebP first and dropping
 * quality until it fits. Returns undefined when the canvas cannot be read
 * (a tainted canvas, or a WebGL context with no preserved drawing buffer).
 */
export function canvasToThumbnail(canvas: HTMLCanvasElement, options: ThumbnailOptions = {}): string | undefined {
  const width = options.width ?? THUMBNAIL_WIDTH;
  const height = options.height ?? Math.round((width * (canvas.height || 2)) / (canvas.width || 3));
  const maxBytes = options.maxBytes ?? THUMBNAIL_MAX_BYTES;
  if (canvas.width < MIN_SOURCE_SIZE || canvas.height < MIN_SOURCE_SIZE) return undefined;

  const scratch = document.createElement('canvas');
  scratch.width = width;
  scratch.height = height;
  const ctx = scratch.getContext('2d');
  if (!ctx) return undefined;

  // Cover, not stretch: the map is cropped to the card's shape, which is what
  // a reader expects a preview of a map to look like.
  const scale = Math.max(width / canvas.width, height / canvas.height);
  const drawWidth = canvas.width * scale;
  const drawHeight = canvas.height * scale;
  ctx.imageSmoothingQuality = 'high';
  try {
    ctx.drawImage(canvas, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
  } catch {
    return undefined;
  }

  let best: string | undefined;
  for (const mime of MIME_ORDER) {
    for (const quality of [options.quality ?? 0.72, 0.6, 0.45, 0.32]) {
      let url: string;
      try {
        url = scratch.toDataURL(mime, quality);
      } catch {
        break;
      }
      // A browser with no WebP encoder silently returns a PNG.
      if (!url.startsWith(`data:${mime}`)) break;
      best ??= url;
      if (url.length <= maxBytes) return url;
      best = url.length < best.length ? url : best;
    }
  }
  return best;
}

/** True when a thumbnail string is a data URI rather than something fetchable. */
export const isDataThumbnail = (thumbnail: string | undefined): boolean => typeof thumbnail === 'string' && thumbnail.startsWith('data:');

/**
 * True when a data-URI thumbnail is too small to be a picture of a map: the
 * mark of a capture taken before the map rendered, or from a torn-down canvas.
 * A fetchable URL is never suspect — its bytes are not in the string.
 */
export const isSuspectThumbnail = (thumbnail: string | undefined): boolean =>
  isDataThumbnail(thumbnail) && (thumbnail as string).length < THUMBNAIL_MIN_BYTES;
