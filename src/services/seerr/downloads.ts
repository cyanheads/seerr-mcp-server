/**
 * @fileoverview The download-progress shape every request and media output shares.
 * Seerr copies each configured Radarr/Sonarr service's queue about once a minute and
 * attaches the matching items to a title, one list per quality track. The projection
 * from the raw items is `redactDownloads` in `normalizers.ts`; this file owns the
 * output fields and how `format()` renders them.
 * @module services/seerr/downloads
 */

import { z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

const DownloadSchema = z
  .object({
    status: z
      .string()
      .optional()
      .describe(
        'Queue state as Radarr/Sonarr reports it, e.g. "downloading", "queued", "paused", or "completed" (downloaded, waiting for import).',
      ),
    percent: z
      .number()
      .optional()
      .describe(
        'Percent downloaded, 0–100, rounded down to one decimal; omitted when the size is unknown.',
      ),
    sizeBytes: z
      .number()
      .optional()
      .describe('Total size in bytes; for a season pack, the size of the whole pack.'),
    sizeLeftBytes: z.number().optional().describe('Bytes still to download.'),
    timeLeft: z
      .string()
      .optional()
      .describe(
        'Time left as [days.]hh:mm:ss, e.g. "00:02:56", or "9.18:37:39" for 9 days and 18 hours.',
      ),
    estimatedCompletionTime: z.string().optional().describe('Estimated finish time (ISO 8601).'),
    episodes: z
      .array(
        z
          .object({
            seasonNumber: z.number().describe('Season number; 0 = Specials.'),
            episodeNumber: z.number().describe('Episode number within the season.'),
          })
          .describe('An episode in this download.'),
      )
      .optional()
      .describe(
        'TV only: episodes in this download; a season pack lists several. It can hold more than are listed, since each episode is one of the 10 queue records Seerr reads.',
      ),
  })
  .describe('One download in the Radarr/Sonarr queue.');

export type DomainDownload = z.infer<typeof DownloadSchema>;

/** Progress per quality track; a track with nothing in the queue is omitted. */
export interface DomainDownloads {
  downloads?: DomainDownload[] | undefined;
  downloads4k?: DomainDownload[] | undefined;
}

/** The two output fields, spread into every schema that returns {@link DomainDownloads}. */
export const downloadFields = {
  downloads: z
    .array(DownloadSchema)
    .optional()
    .describe(
      'Non-4K downloads Radarr/Sonarr has queued for this title, any season, as Seerr last read them (normally within a minute). Omitted when Seerr shows none, which does not prove nothing is downloading: Seerr reads only the first 10 queue records of each service, and none from a service with scanning off.',
    ),
  downloads4k: z
    .array(DownloadSchema)
    .optional()
    .describe('The same for the 4K copy, which downloads through a separate service.'),
};

/**
 * Render both tracks for `format()`, one line per download with every field it carries.
 * Plain lines, not list items: a list item would absorb the line that follows it.
 */
export function downloadLines({ downloads, downloads4k }: DomainDownloads): string[] {
  return [
    ...(downloads ?? []).map((download) => `**Download:** ${downloadText(download)}`),
    ...(downloads4k ?? []).map((download) => `**Download 4K:** ${downloadText(download)}`),
  ];
}

function downloadText(download: DomainDownload): string {
  const facts: string[] = [];
  if (download.status) facts.push(escapeMarkdownInline(download.status));
  if (download.percent !== undefined) facts.push(`${download.percent}%`);
  if (download.sizeLeftBytes !== undefined) facts.push(`${download.sizeLeftBytes} bytes left`);
  if (download.sizeBytes !== undefined) facts.push(`${download.sizeBytes} bytes total`);
  if (download.timeLeft) facts.push(`time left ${escapeMarkdownInline(download.timeLeft)}`);
  if (download.estimatedCompletionTime)
    facts.push(`estimated finish ${escapeMarkdownInline(download.estimatedCompletionTime)}`);
  if (download.episodes)
    facts.push(
      `episodes ${download.episodes.map((e) => `S${e.seasonNumber}E${e.episodeNumber}`).join(', ')}`,
    );
  return facts.length > 0 ? facts.join(' | ') : 'in the queue, no details reported';
}
