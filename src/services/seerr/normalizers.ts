/**
 * @fileoverview The mandatory PII / infrastructure redaction choke point. Every
 * raw Seerr payload is projected to a domain shape HERE — never in `format()` —
 * so both `structuredContent` and `content[]` are clean by construction.
 *
 * Live Seerr payloads leak operator-private data that must NEVER reach tool output:
 *   - `User` objects (BOTH `requestedBy` and `modifiedBy`): email, Plex/Jellyfin
 *     auth tokens, `jellyfinUserId`, `plexId`, avatar, permissions bitfield, quotas.
 *   - `MediaInfo.serviceUrl` / `serviceUrl4k`: internal `http://<tailscale-ip>:<port>/…`.
 *   - `jellyfinMediaId`, `ratingKey`, etc. on `MediaInfo`.
 *   - Queue items (`MediaInfo.downloadStatus` / `downloadStatus4k`): `title` is the
 *     release name and `downloadId` the download client's hash.
 *   - Radarr/Sonarr `activeDirectory` + `activeAnimeDirectory` and root-folder `path`
 *     (filesystem paths) — gated behind `includePaths`.
 *   - `/settings/public` `vapidPublic` (push key) + `plexClientIdentifier` (Plex UUID).
 *
 * The projection functions below allow-list the fields they emit. They read named
 * fields off the raw object and drop everything else — a leaked field cannot pass
 * through because it is never copied. The base URL and API key live only in config
 * and likewise never appear in any projected shape.
 * @module services/seerr/normalizers
 */

import type { DomainDownload, DomainDownloads } from './downloads.js';
import type { SeerrFlavor } from './flavor.js';
import { type DecodedStatus, decodeMediaStatus, decodeRequestStatus } from './status.js';
import type {
  DomainUser,
  RawDownloadingItem,
  RawEpisode,
  RawMediaInfo,
  RawMediaRequest,
  RawRootFolder,
  RawSeason,
  RawServiceProfile,
  RawUser,
} from './types.js';

/**
 * Project a raw `User` to `{ id, displayName }` — the ONLY user shape allowed in
 * output. `displayName` is the first present of `username` → `jellyfinUsername` →
 * `plexUsername` → Seerr's own `displayName` → `User #<id>`. Every other field
 * (email, tokens, IDs, avatar, permissions, quotas) is dropped by omission.
 */
export function redactUser(raw: RawUser): DomainUser {
  const displayName =
    raw.username ??
    raw.jellyfinUsername ??
    raw.plexUsername ??
    raw.displayName ??
    `User #${raw.id}`;
  return { id: raw.id, displayName };
}

/** Decoded availability projected from a raw `MediaInfo`. `status4k` is omitted when absent. */
export interface DomainAvailability {
  status: DecodedStatus;
  status4k?: DecodedStatus;
}

/**
 * Project the availability fields of a raw `MediaInfo` to decoded `{ status, status4k? }`.
 * Reads ONLY `status` / `status4k` — `serviceUrl`, `jellyfinMediaId`, `ratingKey`,
 * and the rest of the leak surface are never touched. Status 1 (`unknown`) is the
 * fallback when the raw status is absent.
 */
export function redactAvailability(raw: RawMediaInfo, flavor?: SeerrFlavor): DomainAvailability {
  const status = decodeMediaStatus(raw.status ?? 1, flavor);
  return {
    status,
    ...(typeof raw.status4k === 'number'
      ? { status4k: decodeMediaStatus(raw.status4k, flavor) }
      : {}),
  };
}

/** Both media statuses of a request's `media`, as request-shaped output names them. */
export interface DomainMediaStatuses {
  mediaStatus?: DecodedStatus;
  mediaStatus4k?: DecodedStatus;
}

/** Project a request's `media` to its decoded statuses, omitting a track it doesn't carry. */
export function redactMediaStatuses(
  media: RawMediaInfo | undefined,
  flavor?: SeerrFlavor,
): DomainMediaStatuses {
  return {
    ...(typeof media?.status === 'number'
      ? { mediaStatus: decodeMediaStatus(media.status, flavor) }
      : {}),
    ...(typeof media?.status4k === 'number'
      ? { mediaStatus4k: decodeMediaStatus(media.status4k, flavor) }
      : {}),
  };
}

/**
 * Project the queue items Seerr attached to a title, one list per quality track. The
 * release name and the download client's hash group the items and are dropped here.
 */
export function redactDownloads(media: RawMediaInfo | undefined): DomainDownloads {
  const downloads = mergeQueueItems(media?.downloadStatus);
  const downloads4k = mergeQueueItems(media?.downloadStatus4k);
  return {
    ...(downloads.length > 0 ? { downloads } : {}),
    ...(downloads4k.length > 0 ? { downloads4k } : {}),
  };
}

/**
 * One entry per download. Sonarr repeats a season pack once per episode, each time with
 * the whole pack's size, so items sharing a `downloadId` merge into one that lists its
 * episodes. The release name stands in where none is sent: Overseerr never sends one,
 * and Sonarr has none for a release it hasn't handed to the client yet. An item that
 * names no episode is never part of a pack, so a release name alone doesn't merge two.
 */
function mergeQueueItems(items: RawDownloadingItem[] | undefined): DomainDownload[] {
  if (!Array.isArray(items)) return [];
  const groups = new Map<unknown, [RawDownloadingItem, ...RawDownloadingItem[]]>();
  for (const item of items) {
    if (!item) continue;
    const key = item.downloadId
      ? `id:${item.downloadId}`
      : item.title && item.episode
        ? `name:${item.title}`
        : item;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return Array.from(groups.values(), projectDownload);
}

/**
 * Project one download from its queue items, which differ only in `episode`. Both sizes
 * are 0 while a magnet's metadata is still being fetched, which is an unknown size, not
 * a finished download, so neither is returned. A value of the wrong type is dropped: the
 * queue is secondary to the title or request it arrived with.
 */
function projectDownload(items: [RawDownloadingItem, ...RawDownloadingItem[]]): DomainDownload {
  const [{ status, size, sizeLeft, timeLeft, estimatedCompletionTime }] = items;
  const sizeKnown = typeof size === 'number' && size > 0;
  const percent = percentDone(size, sizeLeft);
  const episodes = items
    .flatMap(({ episode }) =>
      typeof episode?.seasonNumber === 'number' && typeof episode.episodeNumber === 'number'
        ? [{ seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber }]
        : [],
    )
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  return {
    ...(typeof status === 'string' && status ? { status } : {}),
    ...(percent !== undefined ? { percent } : {}),
    ...(sizeKnown ? { sizeBytes: size } : {}),
    ...(sizeKnown && typeof sizeLeft === 'number' ? { sizeLeftBytes: sizeLeft } : {}),
    ...(typeof timeLeft === 'string' && timeLeft ? { timeLeft } : {}),
    ...(typeof estimatedCompletionTime === 'string' && estimatedCompletionTime
      ? { estimatedCompletionTime }
      : {}),
    ...(episodes.length > 0 ? { episodes } : {}),
  };
}

/**
 * Percent downloaded, floored to one decimal so an unfinished download never reads
 * 100. `undefined` when the sizes don't describe a share of anything.
 */
function percentDone(size: number | undefined, sizeLeft: number | undefined): number | undefined {
  if (typeof size !== 'number' || typeof sizeLeft !== 'number' || size <= 0) return;
  if (sizeLeft < 0 || sizeLeft > size) return;
  return Math.floor(((size - sizeLeft) * 1000) / size) / 10;
}

/** Normalize requested season numbers off a raw request — handles both `number[]` and `{seasonNumber}[]`. */
export function normalizeSeasons(raw: RawMediaRequest): number[] {
  const seasons = raw.seasons;
  if (!Array.isArray(seasons)) return [];
  return seasons
    .map((s) => (typeof s === 'number' ? s : s?.seasonNumber))
    .filter((n): n is number => typeof n === 'number');
}

/** The latest-request projection surfaced on detail/preview outputs. */
export interface DomainLatestRequest {
  is4k: boolean;
  requestId: number;
  status: DecodedStatus;
}

/**
 * Pick the most recent request from a raw `MediaInfo.requests[]` — at any quality
 * and in any state, declined and completed included — and project it to
 * `{ requestId, status, is4k }`. Returns `undefined` when there are no requests.
 */
export function redactLatestRequest(
  media: RawMediaInfo | undefined,
): DomainLatestRequest | undefined {
  const latest = newestOf(requestsOf(media));
  if (!latest) return;
  return {
    requestId: latest.id,
    status: decodeRequestStatus(latest.status ?? 1),
    is4k: latest.is4k === true,
  };
}

/** States of a movie's first same-quality request that make Seerr refuse another one. */
const BLOCKING_REQUEST_LABELS = new Set(['pending', 'approved', 'failed']);

/**
 * The user Seerr and Overseerr act as for an API key sent without `X-API-User`
 * (`server/middleware/auth.ts`). This server sends neither that header nor a `userId`.
 */
const API_KEY_USER_ID = 1;

/**
 * Seerr's `MediaStatus.DELETED`, which exempts a title from the auto-request rule.
 * Compared raw: Overseerr has no such exemption and never sends 7.
 */
const SEERR_DELETED_STATUS = 7;

/**
 * ID of the request Seerr's duplicate check refused a new submit on, or `undefined`
 * when none is named. Mirrors `MediaRequest.request` (Seerr v3.5.2, Overseerr
 * v1.35.0), which loads every request for the title at the submitted quality,
 * unordered, and answers HTTP 409 when either, in this order,
 *   - the title is a movie and the first row is neither declined nor completed, or
 *   - a row by the same requesting user is an auto-request and, on Seerr, the media at
 *     that quality isn't deleted (movies and TV, whatever the row's state or seasons).
 * The first row is taken as the lowest request `id` at that quality, sorted here
 * because `mediaInfo.requests` arrives unordered, and named only when its status
 * decodes to pending, approved, or failed. A missing `is4k` counts as non-4K.
 */
export function duplicateBlockerId(
  media: RawMediaInfo | undefined,
  mediaType: 'movie' | 'tv',
  is4k: boolean,
): number | undefined {
  const sameQuality = requestsOf(media)
    .filter((r) => (r.is4k === true) === is4k)
    .sort((a, b) => a.id - b.id);

  const [first] = sameQuality;
  if (
    mediaType === 'movie' &&
    typeof first?.status === 'number' &&
    BLOCKING_REQUEST_LABELS.has(decodeRequestStatus(first.status).label)
  ) {
    return first.id;
  }

  if ((is4k ? media?.status4k : media?.status) === SEERR_DELETED_STATUS) return;
  return sameQuality.find((r) => r.isAutoRequest === true && r.requestedBy?.id === API_KEY_USER_ID)
    ?.id;
}

/** `MediaInfo.requests[]`, or an empty list when the detail carries none (or no array). */
function requestsOf(media: RawMediaInfo | undefined): RawMediaRequest[] {
  const requests = media?.requests;
  return Array.isArray(requests) ? requests : [];
}

/** The newest of a set of requests by `requestSortKey`; `undefined` for an empty set. */
function newestOf(requests: RawMediaRequest[]): RawMediaRequest | undefined {
  if (requests.length === 0) return;
  return requests.reduce((newest, r) => (requestSortKey(r) >= requestSortKey(newest) ? r : newest));
}

/** Sort key for "most recent" request — `createdAt` epoch, falling back to `id`. */
function requestSortKey(r: RawMediaRequest): number {
  const t = r.createdAt ? Date.parse(r.createdAt) : Number.NaN;
  return Number.isNaN(t) ? r.id : t;
}

/** Project a raw season summary (TV detail) — allow-listed fields only. */
export function redactSeason(raw: RawSeason): {
  seasonNumber: number;
  name: string;
  episodeCount: number;
  airDate: string | null;
} {
  return {
    seasonNumber: raw.seasonNumber ?? 0,
    name: raw.name ?? '',
    episodeCount: raw.episodeCount ?? 0,
    airDate: raw.airDate ?? null,
  };
}

/** Project a raw episode (season detail) — allow-listed fields only; `overview` omitted when empty. */
export function redactEpisode(raw: RawEpisode): {
  episodeNumber: number;
  name: string;
  airDate: string | null;
  overview?: string;
} {
  const overview = raw.overview?.trim();
  return {
    episodeNumber: raw.episodeNumber ?? 0,
    name: raw.name ?? '',
    airDate: raw.airDate ?? null,
    ...(overview ? { overview } : {}),
  };
}

/** Project a raw quality profile to `{ id, name }`. */
export function redactProfile(raw: RawServiceProfile): { id: number; name: string } {
  return { id: raw.id, name: raw.name ?? `Profile ${raw.id}` };
}

/**
 * Project a raw root folder. Paths and free space are operator-private and are
 * surfaced ONLY when `includePaths` is true; otherwise this returns `undefined`
 * so the caller omits the folder entirely rather than emitting an empty shell.
 */
export function redactRootFolder(
  raw: RawRootFolder,
  includePaths: boolean,
): { path: string; freeSpace?: number } | undefined {
  if (!includePaths) return;
  return {
    path: raw.path ?? '',
    ...(typeof raw.freeSpace === 'number' ? { freeSpace: raw.freeSpace } : {}),
  };
}

/** Fully-redacted single-request projection — the shared shape behind seerr_request_status and the resource. */
export interface DomainRequestDetail extends DomainMediaStatuses, DomainDownloads {
  createdAt: string;
  is4k: boolean;
  mediaType: 'movie' | 'tv';
  requestedBy: DomainUser;
  requestId: number;
  requestStatus: DecodedStatus;
  routing: { serverId?: number; profileName?: string; is4k: boolean };
  seasons?: number[];
  stateGuidance?: string;
  title?: string;
  tmdbId?: number;
  updatedAt: string;
}

/**
 * Project a raw `MediaRequest` (single-request / created shape) to the redacted
 * `DomainRequestDetail`. The media-type discriminator is `type` (not `mediaType`);
 * `requestedBy` is projected to `{ id, displayName }`; `modifiedBy`, `serviceUrl`,
 * tokens, and paths are dropped by omission. `routing` carries names/IDs only.
 * `title` is never set here — request objects have no title field, so it is
 * joined from the media detail endpoint by `hydrateRequestTitle` (`titles.ts`),
 * keeping this projection sync and I/O-free; `flavor` comes from `resolveFlavor`.
 * `stateGuidance` reads the 4K status and queue for a 4K request, and the non-4K
 * ones otherwise.
 */
export function projectRequestDetail(
  raw: RawMediaRequest,
  flavor?: SeerrFlavor,
): DomainRequestDetail {
  const mediaType: 'movie' | 'tv' = raw.type === 'tv' ? 'tv' : 'movie';
  const requestStatus = decodeRequestStatus(raw.status ?? 1);
  const statuses = redactMediaStatuses(raw.media, flavor);
  const downloads = redactDownloads(raw.media);
  const seasons = normalizeSeasons(raw);
  const is4k = raw.is4k === true;
  /**
   * A 4K request downloads through the 4K Radarr/Sonarr service, whose progress
   * lives on `status4k` — the non-4K `status` describes a separate pipeline and
   * commonly sits at `unknown` while the 4K copy is already processing.
   */
  const availability = (is4k && statuses.mediaStatus4k) || statuses.mediaStatus;
  const queueField = is4k ? 'downloads4k' : 'downloads';
  const queued = (downloads[queueField] ?? []).some((d) => mayCover(d, seasons));
  const guidance = stateGuidanceFor(requestStatus, availability, queued ? queueField : undefined);
  const tmdbId = raw.media?.tmdbId;

  return {
    requestId: raw.id,
    mediaType,
    ...(typeof tmdbId === 'number' ? { tmdbId } : {}),
    requestStatus,
    ...statuses,
    ...downloads,
    is4k,
    ...(seasons.length > 0 ? { seasons } : {}),
    requestedBy: raw.requestedBy ? redactUser(raw.requestedBy) : { id: 0, displayName: 'Unknown' },
    routing: {
      ...(typeof raw.serverId === 'number' ? { serverId: raw.serverId } : {}),
      ...(raw.profileName ? { profileName: raw.profileName } : {}),
      is4k,
    },
    createdAt: raw.createdAt ?? '',
    updatedAt: raw.updatedAt ?? '',
    ...(guidance ? { stateGuidance: guidance } : {}),
  };
}

/**
 * Whether a download can belong to a request for `seasons`. A movie download, a TV one
 * whose episodes are unknown, and any download under a request that lists no seasons
 * can't be ruled out, so they count.
 */
function mayCover(download: DomainDownload, seasons: number[]): boolean {
  if (seasons.length === 0 || !download.episodes) return true;
  return download.episodes.some((e) => seasons.includes(e.seasonNumber));
}

/**
 * Why an approved request can have nothing in the queue. An empty list is normal, and
 * it isn't proof either: Seerr asks each service for its queue without a page size and
 * gets the default first page of 10.
 */
const NO_DOWNLOAD_NOTE =
  'Seerr shows no download for this request, which is normal while no release has been found or an imported file waits for the next library scan. Seerr reads only the first 10 queue records of each service, so a download can also be missing here.';

/**
 * A completed request's hint. Seerr leaves the request `completed` when its media is later
 * deleted or its title blocklisted, so only the media label says the copy may be gone.
 */
function completedGuidance(availability: DecodedStatus | undefined): string {
  switch (availability?.label) {
    case 'deleted':
      return 'This request completed, but the media has since been deleted. Request it again only if it should come back.';
    case 'blocklisted':
      return 'This request completed, but the title has since been blocklisted, so Seerr refuses new requests for it.';
    case 'blocklisted_or_deleted':
      return 'This request completed, but the title has since been deleted or blocklisted. Request it again only if it should come back; Seerr refuses a blocklisted title.';
    default:
      return 'This request is complete. The media should be available to watch.';
  }
}

/**
 * Derive a next-step hint from the decoded request status, the availability that
 * tracks THIS request (`status4k` for a 4K request, `status` otherwise), and the
 * output field holding a download for it, if any. Says something is in the queue only
 * when that field shows it.
 */
function stateGuidanceFor(
  requestStatus: DecodedStatus,
  availability: DecodedStatus | undefined,
  queueField: keyof DomainDownloads | undefined,
): string | undefined {
  switch (requestStatus.label) {
    case 'pending':
      return queueField
        ? `Awaiting approval in Seerr, though Radarr/Sonarr already has this title in its queue. ${queueField} shows the state and progress.`
        : 'Awaiting approval in Seerr. An operator must approve it before it downloads.';
    case 'declined':
      return 'This request was declined in Seerr. Re-request only if the decision should change.';
    case 'failed':
      return 'This request failed in Seerr. Retry it from the Seerr UI; the API does not expose a retry.';
    case 'completed':
      return completedGuidance(availability);
    case 'approved':
      break;
    default:
      return;
  }
  if (availability?.label === 'available') return 'Media is available to watch.';
  if (queueField) {
    return availability?.label === 'partially_available'
      ? `Some of this title is available, and Radarr/Sonarr has more in its queue. ${queueField} shows the state and progress.`
      : `Approved, and Radarr/Sonarr has this title in its queue. ${queueField} shows the state and progress.`;
  }
  switch (availability?.label) {
    case 'processing':
    case 'pending':
      return `Approved. ${NO_DOWNLOAD_NOTE}`;
    case 'partially_available':
      return `Approved, and some of this title is available. ${NO_DOWNLOAD_NOTE}`;
    case 'unknown':
      return 'Approved, but no download has started — if it stays stuck, retry the request in the Seerr UI.';
    default:
      return;
  }
}
