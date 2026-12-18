/**
 * @fileoverview seerr_list_requests — review recent requests and their lifecycle.
 * Wraps `GET /request`. Echoes the applied filters and decodes every numeric
 * status. The media-type discriminator is the raw `type` field (not `mediaType`);
 * `requestedBy` is PII-redacted. The request object has no title field, so
 * `title` is unpopulated unless `includeTitles` is set — that opt-in costs one
 * media fetch per DISTINCT `(mediaType, tmdbId)` on the page, and rows that
 * cannot be hydrated degrade to no title plus an enrichment notice. The total
 * count comes from `pageInfo.results`.
 * @module mcp-server/tools/definitions/list-requests.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { escapeMarkdownHeading } from '@/mcp-server/tools/escape-markdown-heading.js';
import { downloadFields, downloadLines } from '@/services/seerr/downloads.js';
import { resolveFlavor } from '@/services/seerr/flavor.js';
import {
  normalizeSeasons,
  redactDownloads,
  redactMediaStatuses,
  redactUser,
} from '@/services/seerr/normalizers.js';
import { getSeerrService } from '@/services/seerr/seerr-service.js';
import { decodeRequestStatus, StatusRef, statusText } from '@/services/seerr/status.js';
import { resolveTitles, type TitleKey, titleKeyOf } from '@/services/seerr/titles.js';

/** Pluralize "request" for a notice count. */
function requestCount(n: number): string {
  return `${n} request${n === 1 ? '' : 's'}`;
}

export const listRequestsTool = tool('seerr_list_requests', {
  title: 'seerr-mcp-server: list requests',
  description:
    'List recent media requests with their lifecycle status and any download progress. Filter by status, media type, and requester; echoes the applied filters and decodes every numeric status. Pass a requestId from the results to seerr_request_status for full detail. Titles are not on request objects — set includeTitles to resolve them, or fetch one with seerr_get_media.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    filter: z
      .enum([
        'all',
        'approved',
        'available',
        'pending',
        'processing',
        'unavailable',
        'failed',
        'deleted',
        'completed',
      ])
      .default('all')
      .describe(
        'Lifecycle filter. "pending" = awaiting approval; "processing" = approved but not fully available yet, downloading or not; "available" = ready to watch; "failed" = needs retry in Seerr. "deleted" and "completed" need Seerr, Jellyseerr 2.6+, or Overseerr 1.35+.',
      ),
    mediaType: z
      .enum(['movie', 'tv', 'all'])
      .default('all')
      .describe(
        'Restrict to movies, TV, or both. "movie" and "tv" need Seerr or Jellyseerr 2.6+; Overseerr rejects them, so use "all" there.',
      ),
    requestedById: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Seerr numeric user ID to show only one requester's requests. Omit for all requesters.",
      ),
    sort: z
      .enum(['added', 'modified'])
      .default('added')
      .describe('Sort key: when the request was created ("added") or last changed ("modified").'),
    sortDirection: z
      .enum(['asc', 'desc'])
      .default('desc')
      .describe(
        'Sort direction. Default desc shows the most recent first. "asc" needs Seerr or Jellyseerr 2.2+; Overseerr always returns newest first and rejects "asc".',
      ),
    take: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20)
      .describe('Page size — max requests to return in one call.'),
    skip: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe('Number of requests to skip for pagination (offset). Use take+skip to page.'),
    includeTitles: z
      .boolean()
      .default(false)
      .describe(
        'Resolve each row\'s title. Default false keeps the call to a single upstream read; true adds one media lookup per distinct title on the page (rows sharing a title, such as a 4K and a non-4K request, resolve once). Rows that cannot be resolved keep every other field and stay "Untitled".',
      ),
  }),
  output: z.object({
    requests: z
      .array(
        z
          .object({
            requestId: z.number().describe('Request ID — pass to seerr_request_status.'),
            mediaType: z.enum(['movie', 'tv']).describe('Movie or TV.'),
            title: z
              .string()
              .optional()
              .describe(
                'Title of the requested media. Present only when includeTitles was set and the lookup succeeded — request objects carry no title field.',
              ),
            tmdbId: z.number().optional().describe('TMDB ID of the requested media.'),
            requestStatus: StatusRef.describe('Decoded request status {raw,label}.'),
            mediaStatus: StatusRef.optional().describe(
              'Decoded availability of the non-4K copy {raw,label} (from media.status).',
            ),
            mediaStatus4k: StatusRef.optional().describe(
              'Decoded availability of the 4K copy {raw,label} (from media.status4k). The 4K copy downloads through a separate Radarr/Sonarr service, so this is the field that tracks an is4k request.',
            ),
            ...downloadFields,
            is4k: z.boolean().describe('Whether this is a 4K request.'),
            seasons: z
              .array(z.number())
              .optional()
              .describe(
                'Requested season numbers (TV); empty array or omitted for movies or full-series requests.',
              ),
            requestedBy: z
              .object({
                id: z.number().describe('Requester user ID.'),
                displayName: z.string().describe('Requester display name (no email/tokens).'),
              })
              .describe('Who requested it — id + display name only.'),
            createdAt: z.string().describe('ISO timestamp the request was created.'),
          })
          .describe('A single media request and its decoded lifecycle state.'),
      )
      .describe('Matching requests, most-recent first by default.'),
  }),
  enrichment: {
    totalCount: z.number().describe('Total requests matching the filter, before pagination.'),
    appliedFilters: z
      .object({
        filter: z.string().describe('The lifecycle filter applied.'),
        mediaType: z.string().describe('The media-type filter applied.'),
        sort: z.string().describe('The sort key applied.'),
        sortDirection: z.string().describe('The sort direction applied.'),
      })
      .describe('The filter set the server applied to the request list.'),
    truncated: z
      .boolean()
      .optional()
      .describe('True when the page filled to the take limit (more may exist).'),
    shown: z.number().optional().describe('Number of requests returned.'),
    cap: z.number().optional().describe('The take limit that was applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Combined guidance for this page: the paging hint when the result was capped, a broaden-the-filter hint when nothing matched, and disclosure when includeTitles left some rows without a title. All applicable parts are joined into this one field.',
      ),
  },
  enrichmentTrailer: {
    appliedFilters: {
      render: (f: { filter: string; mediaType: string; sort: string; sortDirection: string }) =>
        `**Filters:** status=${f.filter}, media=${f.mediaType}, sort=${f.sort} ${f.sortDirection}`,
    },
  },
  errors: [
    {
      reason: 'unsupported_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Seerr rejected the list query with HTTP 400: the instance is a version that does not accept the requested mediaType, sortDirection, or filter value.',
      /**
       * The first retry keeps `filter`: Overseerr 1.35 rejects `mediaType` but accepts
       * "deleted", so dropping both would lose a filter the instance supports. Seerr
       * selects "failed" and "completed" on the request status, "deleted" on the media
       * status (status4k for a 4K request).
       */
      recovery:
        'Retry with mediaType "all" and the default sortDirection, keeping filter. If that is rejected too and filter was "failed", "completed", or "deleted", retry with filter "all" and pick the rows yourself: "failed" and "completed" by each row\'s requestStatus, "deleted" by its mediaStatus (mediaStatus4k on an is4k row).',
      /** Raised by the service-layer classifier in `services/seerr/errors.ts`, not by a handler `ctx.fail`. */
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const seerr = getSeerrService();
    const response = await seerr.listRequests(
      {
        filter: input.filter,
        mediaType: input.mediaType,
        sort: input.sort,
        sortDirection: input.sortDirection,
        take: input.take,
        skip: input.skip,
        ...(typeof input.requestedById === 'number' ? { requestedById: input.requestedById } : {}),
      },
      ctx,
    );

    const rows = response.results ?? [];
    const typeOf = (r: (typeof rows)[number]) =>
      r.type === 'tv' ? ('tv' as const) : ('movie' as const);

    /**
     * Hydration is opt-in because its cost scales with the page: with
     * includeTitles unset this stays a single upstream read, exactly as before.
     */
    const lookup = input.includeTitles
      ? await resolveTitles(
          rows.flatMap<TitleKey>((r) =>
            typeof r.media?.tmdbId === 'number'
              ? [{ mediaType: typeOf(r), tmdbId: r.media.tmdbId }]
              : [],
          ),
          seerr,
          ctx,
        )
      : undefined;

    const flavor = await resolveFlavor(
      rows.map((r) => r.media),
      seerr,
      ctx,
    );
    const requests = rows.map((r) => {
      const mediaType = typeOf(r);
      const seasons = normalizeSeasons(r);
      const tmdbId = r.media?.tmdbId;
      const title =
        lookup && typeof tmdbId === 'number'
          ? lookup.titles.get(titleKeyOf(mediaType, tmdbId))
          : undefined;
      return {
        requestId: r.id,
        mediaType,
        ...(title ? { title } : {}),
        ...(typeof tmdbId === 'number' ? { tmdbId } : {}),
        requestStatus: decodeRequestStatus(r.status ?? 1),
        ...redactMediaStatuses(r.media, flavor),
        ...redactDownloads(r.media),
        is4k: r.is4k === true,
        ...(seasons.length > 0 ? { seasons } : {}),
        requestedBy: r.requestedBy ? redactUser(r.requestedBy) : { id: 0, displayName: 'Unknown' },
        createdAt: r.createdAt ?? '',
      };
    });

    const total = response.pageInfo?.results ?? requests.length;
    ctx.enrich.total(total);
    ctx.enrich({
      appliedFilters: {
        filter: input.filter,
        mediaType: input.mediaType,
        sort: input.sort,
        sortDirection: input.sortDirection,
      },
    });
    const notices: string[] = [];
    if (requests.length === 0) {
      notices.push(
        `No requests matched filter="${input.filter}", mediaType="${input.mediaType}". Try filter="all" or a different mediaType.`,
      );
    }
    if (lookup) {
      /**
       * Two distinct outcomes, kept apart on purpose: a row with no tmdbId was
       * never hydratable (normal), while a row that had one and still has no
       * title had its lookup attempted and fail.
       */
      const noTmdbId = requests.filter((r) => r.tmdbId === undefined).length;
      const unresolved = requests.filter(
        (r) => r.tmdbId !== undefined && r.title === undefined,
      ).length;
      if (unresolved > 0) {
        notices.push(
          `Title lookup failed for ${requestCount(unresolved)}; those rows keep every other field.`,
        );
      }
      if (noTmdbId > 0) {
        notices.push(`Titles unavailable for ${requestCount(noTmdbId)} with no tmdbId.`);
      }
    }
    /**
     * `enrich.truncated` writes the shared `notice` field, so a hydration
     * disclosure and the pagination hint would silently overwrite each other.
     * Compose them into one string when both apply.
     */
    if (requests.length >= input.take && requests.length < total) {
      const pagination = `Results capped at ${input.take}; showing ${requests.length} of ${total}. Raise take or page with skip.`;
      ctx.enrich.truncated({
        shown: requests.length,
        cap: input.take,
        guidance: [pagination, ...notices].join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    ctx.log.info('Seerr request list fetched', {
      filter: input.filter,
      returned: requests.length,
      total,
      titleLookups: lookup?.uniqueKeys ?? 0,
    });
    return { requests };
  },

  format: (result) => {
    if (result.requests.length === 0) {
      return [{ type: 'text', text: 'No requests matched the filter.' }];
    }
    const lines: string[] = [];
    for (const r of result.requests) {
      lines.push(
        `## Request #${r.requestId} — ${r.title !== undefined ? escapeMarkdownHeading(r.title) : 'Untitled'} (${r.mediaType}, 4K=${r.is4k})`,
      );
      const facts = [
        `**TMDB ID:** ${r.tmdbId ?? 'n/a'}`,
        `**Status:** ${statusText(r.requestStatus)}`,
      ];
      if (r.mediaStatus) facts.push(`**Media:** ${statusText(r.mediaStatus)}`);
      if (r.mediaStatus4k) facts.push(`**Media 4K:** ${statusText(r.mediaStatus4k)}`);
      facts.push(
        `**Requested by:** ${escapeMarkdownInline(r.requestedBy.displayName)} (id ${r.requestedBy.id})`,
      );
      if (r.createdAt) facts.push(`**Created:** ${escapeMarkdownInline(r.createdAt)}`);
      lines.push(facts.join(' | '));
      lines.push(...downloadLines(r));
      if (r.seasons && r.seasons.length > 0) lines.push(`**Seasons:** ${r.seasons.join(', ')}`);
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n').trimEnd() }];
  },
});
