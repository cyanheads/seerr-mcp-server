/**
 * @fileoverview seerr_get_media — confirm the exact title before a write. Wraps
 * `GET /movie/{id}` or `GET /tv/{id}`, optionally `GET /tv/{id}/season/{n}` for an
 * episode list. Returns availability + whether a request already exists (derived
 * from `mediaInfo.requests[]`, most-recent first). A missing TMDB id surfaces as a
 * clean `media_not_found` and a season the show lacks as `season_not_found` (Seerr
 * answers both with HTTP 500, classified in the service layer). The show is read
 * before the season, so an unknown show never reports `season_not_found`.
 * @module mcp-server/tools/definitions/get-media.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { escapeMarkdownHeading } from '@/mcp-server/tools/escape-markdown-heading.js';
import { downloadFields, downloadLines } from '@/services/seerr/downloads.js';
import { resolveFlavor, type SeerrFlavor } from '@/services/seerr/flavor.js';
import {
  redactAvailability,
  redactDownloads,
  redactEpisode,
  redactLatestRequest,
  redactSeason,
} from '@/services/seerr/normalizers.js';
import { getSeerrService } from '@/services/seerr/seerr-service.js';
import { StatusRef, statusText } from '@/services/seerr/status.js';
import type { RawMediaInfo } from '@/services/seerr/types.js';

/** Parse a 4-digit year from an ISO-ish date string. */
function yearOf(date: string | undefined): number | undefined {
  if (!date) return;
  const year = Number.parseInt(date.slice(0, 4), 10);
  return Number.isFinite(year) ? year : undefined;
}

/** The `availability` block of either detail endpoint; an untracked title has no `mediaInfo`. */
function availabilityOf(media: RawMediaInfo | undefined, flavor: SeerrFlavor | undefined) {
  const openRequest = redactLatestRequest(media);
  return {
    tracked: media !== undefined,
    ...redactAvailability(media ?? {}, flavor),
    ...redactDownloads(media),
    ...(openRequest ? { openRequest } : {}),
  };
}

export const getMediaTool = tool('seerr_get_media', {
  title: 'seerr-mcp-server: get media',
  description:
    "Fetch exact movie or show details by TMDB ID and media type to confirm the right title before any write. Returns availability, download progress while Radarr/Sonarr has the title queued, and the title's latest request, whatever its quality or state. For TV, omit seasonNumber for a per-season summary, or pass a seasonNumber to fetch that season's episode list. Get the tmdbId from seerr_search_media first.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    mediaType: z
      .enum(['movie', 'tv'])
      .describe(
        'Whether tmdbId refers to a movie or TV show. Determines which detail endpoint is queried.',
      ),
    tmdbId: z
      .number()
      .int()
      .positive()
      .describe('TMDB ID from seerr_search_media (the results[].tmdbId field).'),
    seasonNumber: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "TV only: fetch this season's episode list. Season 0 is Specials. Omit for a show-level summary with per-season counts.",
      ),
  }),
  output: z.object({
    tmdbId: z.number().describe('TMDB ID for chaining to seerr_request_media.'),
    mediaType: z.enum(['movie', 'tv']).describe('Movie or TV.'),
    title: z.string().describe('Title (movie) or name (TV).'),
    year: z.number().optional().describe('Release/first-air year; omitted when unknown.'),
    overview: z.string().optional().describe('Synopsis.'),
    runtimeMinutes: z.number().optional().describe('Movie runtime in minutes (movies only).'),
    productionStatus: z
      .string()
      .optional()
      .describe('TMDB production status, e.g. "Released", "Returning Series".'),
    availability: z
      .object({
        tracked: z.boolean().describe('True when Seerr tracks this title.'),
        status: StatusRef.describe('Decoded availability {raw,label}.'),
        status4k: StatusRef.optional().describe('Decoded 4K availability when 4K is enabled.'),
        ...downloadFields,
        openRequest: z
          .object({
            requestId: z
              .number()
              .describe('ID of the latest request — pass to seerr_request_status.'),
            status: StatusRef.describe('Decoded request status {raw,label}.'),
            is4k: z.boolean().describe('Whether the latest request is for 4K.'),
          })
          .optional()
          .describe(
            'Latest request for this title at any quality and in any state, declined and completed included; omitted when the title has none. Read its status and is4k before calling it open or a duplicate.',
          ),
      })
      .describe('Seerr availability + existing-request context for this title.'),
    seasons: z
      .array(
        z
          .object({
            seasonNumber: z.number().describe('Season number; 0 = Specials.'),
            name: z.string().describe('Season name.'),
            episodeCount: z.number().describe('Episode count in this season.'),
            airDate: z
              .string()
              .nullable()
              .describe('Season air date (ISO) or null when unannounced.'),
          })
          .describe('A per-season summary entry.'),
      )
      .optional()
      .describe('TV only: per-season summary (omitted for movies).'),
    episodes: z
      .array(
        z
          .object({
            episodeNumber: z.number().describe('Episode number within the season.'),
            name: z.string().describe('Episode title.'),
            airDate: z.string().nullable().describe('Air date (ISO) or null.'),
            overview: z.string().optional().describe('Episode synopsis.'),
          })
          .describe('An episode entry within the requested season.'),
      )
      .optional()
      .describe('TV only: episode list, present only when seasonNumber was provided.'),
  }),
  errors: [
    {
      reason: 'media_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The TMDB ID does not resolve to a movie/show (Seerr returns HTTP 500 "Unable to retrieve movie.").',
      recovery:
        'Call seerr_search_media to find the correct tmdbId, then retry with the exact ID and matching mediaType.',
      /** Raised by the service-layer classifier in `services/seerr/errors.ts`, not by a handler `ctx.fail`. */
      thrownBy: 'service',
    },
    {
      reason: 'season_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The seasonNumber does not resolve to a season of the show (Seerr returns HTTP 500 "Unable to retrieve season.").',
      recovery:
        "Call seerr_get_media without seasonNumber to list the show's seasons, then retry with one of the listed season numbers.",
      /** Raised by the service-layer classifier in `services/seerr/errors.ts`, not by a handler `ctx.fail`. */
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const seerr = getSeerrService();

    if (input.mediaType === 'movie') {
      const movie = await seerr.getMovie(input.tmdbId, ctx);
      const availability = availabilityOf(
        movie.mediaInfo,
        await resolveFlavor([movie.mediaInfo], seerr, ctx),
      );
      ctx.log.info('Seerr movie detail fetched', {
        tmdbId: input.tmdbId,
        tracked: availability.tracked,
      });
      return {
        tmdbId: movie.id,
        mediaType: 'movie' as const,
        title: movie.title ?? '',
        ...(yearOf(movie.releaseDate) !== undefined ? { year: yearOf(movie.releaseDate) } : {}),
        ...(movie.overview?.trim() ? { overview: movie.overview.trim() } : {}),
        ...(typeof movie.runtime === 'number' ? { runtimeMinutes: movie.runtime } : {}),
        ...(movie.status ? { productionStatus: movie.status } : {}),
        availability,
      };
    }

    // TV
    const tv = await seerr.getTv(input.tmdbId, ctx);
    const availability = availabilityOf(
      tv.mediaInfo,
      await resolveFlavor([tv.mediaInfo], seerr, ctx),
    );

    let episodes: ReturnType<typeof redactEpisode>[] | undefined;
    if (typeof input.seasonNumber === 'number') {
      const season = await seerr.getSeason(input.tmdbId, input.seasonNumber, ctx);
      episodes = (season.episodes ?? []).map(redactEpisode);
    }

    ctx.log.info('Seerr TV detail fetched', {
      tmdbId: input.tmdbId,
      tracked: availability.tracked,
      season: input.seasonNumber,
    });
    return {
      tmdbId: tv.id,
      mediaType: 'tv' as const,
      title: tv.name ?? '',
      ...(yearOf(tv.firstAirDate) !== undefined ? { year: yearOf(tv.firstAirDate) } : {}),
      ...(tv.overview?.trim() ? { overview: tv.overview.trim() } : {}),
      ...(tv.status ? { productionStatus: tv.status } : {}),
      availability,
      seasons: (tv.seasons ?? []).map(redactSeason),
      ...(episodes ? { episodes } : {}),
    };
  },

  format: (result) => {
    const lines: string[] = [];
    const yearPart = result.year !== undefined ? ` (${result.year})` : '';
    lines.push(`# ${escapeMarkdownHeading(result.title)}${yearPart} — ${result.mediaType}`);
    const facts = [`**TMDB ID:** ${result.tmdbId}`];
    if (result.runtimeMinutes !== undefined)
      facts.push(`**Runtime:** ${result.runtimeMinutes} min`);
    if (result.productionStatus)
      facts.push(`**Status:** ${escapeMarkdownInline(result.productionStatus)}`);
    lines.push(facts.join(' | '));

    const a = result.availability;
    const fourK = a.status4k ? ` | 4K: ${statusText(a.status4k)}` : '';
    lines.push(
      `**Tracked by Seerr:** ${a.tracked ? 'Yes' : 'No'} | **Availability:** ${statusText(a.status)}${fourK}`,
    );
    if (a.openRequest) {
      lines.push(
        `**Latest request:** #${a.openRequest.requestId} — status ${statusText(a.openRequest.status)} | 4K=${a.openRequest.is4k} — track with seerr_request_status.`,
      );
    }
    lines.push(...downloadLines(a));
    if (result.overview) {
      lines.push('');
      lines.push(escapeMarkdownInline(result.overview));
    }
    if (result.seasons && result.seasons.length > 0) {
      lines.push('');
      lines.push('## Seasons');
      for (const s of result.seasons) {
        lines.push(
          `- **S${s.seasonNumber} ${escapeMarkdownInline(s.name)}** — ${s.episodeCount} episodes${s.airDate ? ` (aired ${escapeMarkdownInline(s.airDate)})` : ''}`,
        );
      }
    }
    if (result.episodes && result.episodes.length > 0) {
      lines.push('');
      lines.push('## Episodes');
      for (const e of result.episodes) {
        lines.push(
          `- **E${e.episodeNumber} ${escapeMarkdownInline(e.name)}**${e.airDate ? ` (${escapeMarkdownInline(e.airDate)})` : ''}`,
        );
        if (e.overview) lines.push(`  ${escapeMarkdownInline(e.overview)}`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
