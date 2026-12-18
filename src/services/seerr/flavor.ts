/**
 * @fileoverview Which upstream is answering. Overseerr and Seerr/Jellyseerr share one
 * API but not one `MediaStatus` enum: 6 is `DELETED` on Overseerr, which has no
 * blocklist, and `BLOCKLISTED` on the others. Their version numbers overlap, so
 * `/status` can't tell them apart. `/settings/public` can: every Jellyseerr and Seerr
 * release sends a numeric `mediaServerType`, and Overseerr never does.
 * @module services/seerr/flavor
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { causeOf } from './errors.js';
import type { SeerrService } from './seerr-service.js';
import type { RawMediaInfo, RawPublicSettings } from './types.js';

/** `seerr` covers Jellyseerr too: the two share every code this server decodes. */
export type SeerrFlavor = 'seerr' | 'overseerr';

/** The one `MediaStatus` code whose meaning depends on the flavor. */
export const FLAVORED_MEDIA_STATUS = 6;

/**
 * The flavor a `/settings/public` payload establishes, or `undefined` when it carries
 * neither `mediaServerType` nor the `initialized` flag all of them send.
 */
export function flavorOf(settings: RawPublicSettings): SeerrFlavor | undefined {
  if (typeof settings.mediaServerType === 'number') return 'seerr';
  return typeof settings.initialized === 'boolean' ? 'overseerr' : undefined;
}

/**
 * The flavor needed to decode these payloads. Reads the cached settings only when one
 * of them holds the ambiguous code, and returns `undefined` without reading otherwise.
 * The label is secondary to the payload already in hand, so the read gets one attempt
 * and its failure also leaves the flavor unestablished. Throws only when the caller's
 * own signal aborted.
 */
export async function resolveFlavor(
  payloads: ReadonlyArray<RawMediaInfo | undefined>,
  seerr: SeerrService,
  ctx: Context,
): Promise<SeerrFlavor | undefined> {
  const ambiguous = payloads.some(
    (media) => media?.status === FLAVORED_MEDIA_STATUS || media?.status4k === FLAVORED_MEDIA_STATUS,
  );
  if (!ambiguous) return;
  try {
    return flavorOf(await seerr.getPublicSettings(ctx, { maxRetries: 0 }));
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    ctx.log.debug('Seerr settings read failed', { cause: causeOf(error) });
    return;
  }
}
