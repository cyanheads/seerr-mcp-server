/**
 * @fileoverview seerr_request_status — track one request through its lifecycle.
 * Wraps `GET /request/{id}`. Returns decoded request + media status, requester
 * (PII-redacted), a routing summary (names/IDs only — no filesystem paths), and a
 * status-tuned recovery hint. A missing request id surfaces as request_not_found
 * (Seerr's raw HTTP 404 is classified in the service layer). `profileName` is null
 * at this endpoint, so routing.profileName is optional. `title` is not on the
 * request object; it is joined from the media detail endpoint on every call — one
 * request, one extra read, so it needs no opt-in flag. A request with no tmdbId,
 * or a detail lookup that fails, degrades to no title rather than failing.
 * @module mcp-server/tools/definitions/request-status.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { escapeMarkdownHeading } from '@/mcp-server/tools/escape-markdown-heading.js';
import { downloadFields, downloadLines } from '@/services/seerr/downloads.js';
import { resolveFlavor } from '@/services/seerr/flavor.js';
import { projectRequestDetail } from '@/services/seerr/normalizers.js';
import { getSeerrService } from '@/services/seerr/seerr-service.js';
import { StatusRef, statusText } from '@/services/seerr/status.js';
import { hydrateRequestTitle } from '@/services/seerr/titles.js';

export const requestStatusTool = tool('seerr_request_status', {
  title: 'seerr-mcp-server: request status',
  description:
    'Fetch one media request by ID and return its decoded request status, decoded media availability (including 4K), download progress while Radarr/Sonarr has the title queued, requester, a routing summary, and a next-step hint tuned to the current state. Get the requestId from seerr_request_media (created.requestId) or seerr_list_requests.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    requestId: z
      .number()
      .int()
      .positive()
      .describe(
        'Request ID from seerr_request_media (created.requestId) or seerr_list_requests (requests[].requestId).',
      ),
  }),
  output: z.object({
    requestId: z.number().describe('The request ID.'),
    mediaType: z.enum(['movie', 'tv']).describe('Movie or TV.'),
    title: z
      .string()
      .optional()
      .describe(
        'Title of the requested media, joined from the media record; absent when the request carries no tmdbId or the lookup failed.',
      ),
    tmdbId: z.number().optional().describe('TMDB ID of the media.'),
    requestStatus: StatusRef.describe('Decoded request status {raw,label}.'),
    mediaStatus: StatusRef.optional().describe('Decoded media availability {raw,label}.'),
    mediaStatus4k: StatusRef.optional().describe(
      'Decoded 4K availability {raw,label} when applicable.',
    ),
    ...downloadFields,
    is4k: z.boolean().describe('Whether this is a 4K request.'),
    seasons: z.array(z.number()).optional().describe('Requested season numbers (TV).'),
    requestedBy: z
      .object({
        id: z.number().describe('Requester user ID.'),
        displayName: z.string().describe('Requester display name (no email/tokens).'),
      })
      .describe('Who requested it — id + display name only.'),
    routing: z
      .object({
        serverId: z.number().optional().describe('Radarr/Sonarr server ID handling the request.'),
        profileName: z
          .string()
          .optional()
          .describe('Quality profile name; null when not set on this request.'),
        is4k: z.boolean().describe('Whether routed to the 4K service.'),
      })
      .describe('Routing summary — names/IDs only, no filesystem paths.'),
    createdAt: z.string().describe('ISO creation timestamp.'),
    updatedAt: z.string().describe('ISO last-updated timestamp.'),
    stateGuidance: z
      .string()
      .optional()
      .describe(
        'Recovery/next-step hint tuned to the current status, e.g. pending → "awaiting approval".',
      ),
  }),
  errors: [
    {
      reason: 'request_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No request exists with the given ID (Seerr returns HTTP 404 "Request not found.").',
      recovery: 'List requests with seerr_list_requests to find a valid requestId, then retry.',
      /** Raised by the service-layer classifier in `services/seerr/errors.ts`, not by a handler `ctx.fail`. */
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const seerr = getSeerrService();
    const raw = await seerr.getRequest(input.requestId, ctx);
    const flavor = await resolveFlavor([raw.media], seerr, ctx);
    const detail = await hydrateRequestTitle(projectRequestDetail(raw, flavor), seerr, ctx);
    ctx.log.info('Seerr request status fetched', {
      requestId: input.requestId,
      status: detail.requestStatus.label,
      titleResolved: detail.title !== undefined,
    });
    return detail;
  },

  format: (result) => {
    const lines: string[] = [];
    lines.push(
      `# Request #${result.requestId} — ${result.title !== undefined ? escapeMarkdownHeading(result.title) : 'Untitled'} (${result.mediaType}, 4K=${result.is4k})`,
    );
    lines.push(`**TMDB ID:** ${result.tmdbId ?? 'n/a'}`);

    const status = [`**Request:** ${statusText(result.requestStatus)}`];
    if (result.mediaStatus) status.push(`**Media:** ${statusText(result.mediaStatus)}`);
    if (result.mediaStatus4k) status.push(`**Media 4K:** ${statusText(result.mediaStatus4k)}`);
    lines.push(status.join(' | '));
    lines.push(...downloadLines(result));

    lines.push(
      `**Requested by:** ${escapeMarkdownInline(result.requestedBy.displayName)} (id ${result.requestedBy.id})`,
    );
    const routing = [`**Routed 4K=${result.routing.is4k}**`];
    if (result.routing.serverId !== undefined)
      routing.push(`**Server ID:** ${result.routing.serverId}`);
    if (result.routing.profileName)
      routing.push(`**Profile:** ${escapeMarkdownInline(result.routing.profileName)}`);
    lines.push(routing.join(' | '));

    if (result.seasons && result.seasons.length > 0)
      lines.push(`**Seasons:** ${result.seasons.join(', ')}`);
    const timestamps: string[] = [];
    if (result.createdAt) timestamps.push(`**Created:** ${escapeMarkdownInline(result.createdAt)}`);
    if (result.updatedAt) timestamps.push(`**Updated:** ${escapeMarkdownInline(result.updatedAt)}`);
    if (timestamps.length > 0) lines.push(timestamps.join(' | '));
    if (result.stateGuidance) {
      lines.push('');
      lines.push(`> ${result.stateGuidance}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
