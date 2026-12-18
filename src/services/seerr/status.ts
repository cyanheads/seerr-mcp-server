/**
 * @fileoverview Pure status decoders for Seerr's numeric status enums. Every tool
 * output that carries a request status, media availability, or media-server type
 * emits a decoded `{ raw, label }` object via these helpers — never a bare number
 * or bare string. Unknown codes degrade to `{ raw, label: 'unrecognized' }` rather
 * than throwing, so a future Seerr status code still surfaces its raw value.
 * @module services/seerr/status
 */

import { z } from '@cyanheads/mcp-ts-core';
import { FLAVORED_MEDIA_STATUS, flavorOf, type SeerrFlavor } from './flavor.js';
import type { RawPublicSettings } from './types.js';

/**
 * Shared Zod shape for a decoded status. Reused across every tool output and the
 * resource so the `{ raw, label }` contract is identical everywhere.
 */
export const StatusRef = z
  .object({
    raw: z.number().describe('Raw numeric status code from the Seerr API.'),
    label: z.string().describe('Human-readable decoded label for the status code.'),
  })
  .describe('Decoded status: the raw numeric code plus its human-readable label.');

export type DecodedStatus = z.infer<typeof StatusRef>;

/**
 * `MediaRequest.status` codes (request lifecycle). Matches Jellyseerr/Seerr's
 * `MediaRequestStatus` enum. Live Seerr 3.3.0 emits 4 (failed) and 5 (completed)
 * on real requests — over half the requests on a working instance are status 5 —
 * so decoding only 1-3 mislabels every completed/failed request as `unrecognized`.
 */
const REQUEST_STATUS_LABELS: Record<number, string> = {
  1: 'pending',
  2: 'approved',
  3: 'declined',
  4: 'failed',
  5: 'completed',
};

/**
 * `MediaInfo.status` / `MediaInfo.status4k` codes (availability lifecycle) that read
 * the same on every flavor. 6 is missing on purpose: Jellyseerr/Seerr inserted
 * `BLOCKLISTED` there and moved `DELETED` to 7, while Overseerr's enum ends at
 * `DELETED = 6`. {@link FLAVORED_SIX_LABELS} decodes it.
 */
const MEDIA_STATUS_LABELS: Record<number, string> = {
  1: 'unknown',
  2: 'pending',
  3: 'processing',
  4: 'partially_available',
  5: 'available',
  7: 'deleted',
};

/** What a `MediaStatus` of 6 means on each flavor. */
const FLAVORED_SIX_LABELS: Record<SeerrFlavor, string> = {
  seerr: 'blocklisted',
  overseerr: 'deleted',
};

/** `mediaServerType` setting codes. */
const MEDIA_SERVER_LABELS: Record<number, string> = {
  1: 'plex',
  2: 'jellyfin',
  3: 'emby',
};

/** Decode a `MediaRequest.status` numeric code to `{ raw, label }`. */
export function decodeRequestStatus(raw: number): DecodedStatus {
  return { raw, label: REQUEST_STATUS_LABELS[raw] ?? 'unrecognized' };
}

/**
 * Decode a `MediaInfo.status` / `status4k` numeric code to `{ raw, label }`. `flavor`
 * matters for code 6 alone (`resolveFlavor` finds it); without one, 6 decodes to
 * `blocklisted_or_deleted` rather than a guess.
 */
export function decodeMediaStatus(raw: number, flavor?: SeerrFlavor): DecodedStatus {
  if (raw === FLAVORED_MEDIA_STATUS) {
    return { raw, label: flavor ? FLAVORED_SIX_LABELS[flavor] : 'blocklisted_or_deleted' };
  }
  return { raw, label: MEDIA_STATUS_LABELS[raw] ?? 'unrecognized' };
}

/**
 * The media server `/settings/public` describes (plex | jellyfin | emby |
 * unrecognized). Overseerr sends no `mediaServerType` because it supports only Plex.
 */
export function decodeMediaServer(settings: RawPublicSettings): string {
  if (flavorOf(settings) === 'overseerr') return 'plex';
  return MEDIA_SERVER_LABELS[settings.mediaServerType ?? 0] ?? 'unrecognized';
}

/** Render a decoded status for `format()` output as `label (raw)` — surfaces both halves so format-parity holds. */
export function statusText(status: DecodedStatus): string {
  return `${status.label} (${status.raw})`;
}
