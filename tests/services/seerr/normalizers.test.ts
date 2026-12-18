/**
 * @fileoverview Tests for the PII/infra redaction choke point (`normalizers.ts`).
 * These are the security tests: a raw payload carrying every leaked field is run
 * through each projector and the output is asserted to contain NONE of the leaked
 * values — operator email, Plex/Jellyfin tokens, jellyfinUserId, serviceUrl,
 * filesystem paths. Both `requestedBy` and `modifiedBy` are exercised.
 * @module tests/services/seerr/normalizers.test
 */

import { describe, expect, it } from 'vitest';
import {
  duplicateBlockerId,
  projectRequestDetail,
  redactAvailability,
  redactDownloads,
  redactLatestRequest,
  redactRootFolder,
  redactUser,
} from '@/services/seerr/normalizers.js';
import type {
  RawDownloadingItem,
  RawMediaInfo,
  RawMediaRequest,
  RawUser,
} from '@/services/seerr/types.js';

/**
 * A raw User object mirroring the live Seerr 3.3.0 `/request/{id}` payload — every
 * PII-bearing key the real API nests in `requestedBy`/`modifiedBy` is populated
 * (email, Jellyfin/Plex tokens + IDs, avatars, permissions bitfield, quotas,
 * recovery link, warnings, settings). The projector must drop all of them.
 */
const LEAKY_USER: RawUser = {
  id: 1,
  displayName: 'mediauser',
  username: 'mediauser',
  jellyfinUsername: 'mediauser_jf',
  plexUsername: 'mediauser_plex',
  email: 'operator@example.com',
  jellyfinUserId: 'jf-user-abcdef0123456789',
  plexId: 99887766,
  plexToken: 'PLEX-TOKEN-SECRET-xyz',
  jellyfinAuthToken: 'JF-AUTH-TOKEN-SECRET-xyz',
  avatar: 'https://plex.tv/users/abc/avatar?c=123',
  avatarETag: 'etag-SECRET-7788',
  avatarVersion: 4,
  permissions: 4194302,
  recoveryLinkExpirationDate: '2026-01-01T00:00:00.000Z',
  movieQuotaDays: 7,
  movieQuotaLimit: 10,
  tvQuotaDays: 7,
  tvQuotaLimit: 10,
  requestCount: 42,
  userType: 2,
  settings: { discordId: 'discord-SECRET-555', telegramChatId: 'tg-SECRET-666' },
  warnings: ['something'],
};

/** Every PII string that must never appear anywhere in projected output. */
const FORBIDDEN_SUBSTRINGS = [
  'operator@example.com',
  'jf-user-abcdef0123456789',
  'PLEX-TOKEN-SECRET-xyz',
  'JF-AUTH-TOKEN-SECRET-xyz',
  'plex.tv/users',
  'etag-SECRET-7788',
  '99887766',
  '4194302',
  'discord-SECRET-555',
  'tg-SECRET-666',
  '203.0.113.10',
  '/media/Movies',
  '/media/TV',
  '/media/Anime',
  'BBRJkvckubDyCI8tTSieU33p3BFkiq5jL4zqspofvRjAp4TAD30Boci',
  '6ae4010e-0714-4fa9-a179-329e8b4abff9',
];

/** Assert a projected value, serialized, leaks none of the forbidden substrings. */
function assertNoLeaks(value: unknown): void {
  const json = JSON.stringify(value);
  for (const forbidden of FORBIDDEN_SUBSTRINGS) {
    expect(json).not.toContain(forbidden);
  }
}

describe('redactUser', () => {
  it('projects a User to id + displayName only, dropping all PII', () => {
    const projected = redactUser(LEAKY_USER);
    expect(projected).toEqual({ id: 1, displayName: 'mediauser' });
    expect(Object.keys(projected)).toEqual(['id', 'displayName']);
    assertNoLeaks(projected);
  });

  it('falls back through username → jellyfinUsername → plexUsername → displayName → User #id', () => {
    expect(redactUser({ id: 5, jellyfinUsername: 'jf' }).displayName).toBe('jf');
    expect(redactUser({ id: 6, plexUsername: 'px' }).displayName).toBe('px');
    expect(redactUser({ id: 7, displayName: 'dn' }).displayName).toBe('dn');
    expect(redactUser({ id: 8 }).displayName).toBe('User #8');
  });
});

describe('redactAvailability', () => {
  it('reads only status/status4k from a leaky MediaInfo, dropping serviceUrl and IDs', () => {
    const media: RawMediaInfo = {
      id: 12,
      tmdbId: 1275779,
      status: 5,
      status4k: 3,
      serviceUrl: 'http://203.0.113.10:3106/movie/abc',
      serviceUrl4k: 'http://203.0.113.10:3107/movie/abc',
      jellyfinMediaId: 'jf-media-XYZ',
      ratingKey: 'rk-12345',
    };
    const projected = redactAvailability(media);
    expect(projected).toEqual({
      status: { raw: 5, label: 'available' },
      status4k: { raw: 3, label: 'processing' },
    });
    assertNoLeaks(projected);
  });

  it('omits status4k when absent and defaults missing status to unknown(1)', () => {
    expect(redactAvailability({})).toEqual({ status: { raw: 1, label: 'unknown' } });
  });

  it('decodes a 6 on either track by the flavor it is given', () => {
    const media: RawMediaInfo = { status: 6, status4k: 6 };
    expect(redactAvailability(media, 'overseerr')).toEqual({
      status: { raw: 6, label: 'deleted' },
      status4k: { raw: 6, label: 'deleted' },
    });
    expect(redactAvailability(media).status4k?.label).toBe('blocklisted_or_deleted');
  });
});

/** A queue item as Seerr 3.5.2 relays one, release name and client hash included. */
const DOWNLOADING_MOVIE: RawDownloadingItem = {
  externalId: 222,
  estimatedCompletionTime: '2026-12-18T11:18:56.000Z',
  mediaType: 'movie',
  size: 6474029536,
  sizeLeft: 1430241280,
  status: 'downloading',
  timeLeft: '00:02:56',
  title: 'Some.Release.Name.2026.1080p-GROUP',
  downloadId: 'CLIENTHASH0123456789',
};

/** One episode row of a season pack: Sonarr repeats the whole pack's size on each. */
const packItem = (
  seasonNumber: number,
  episodeNumber: number,
  fields: Partial<RawDownloadingItem> = {},
): RawDownloadingItem => ({
  externalId: 31,
  mediaType: 'tv',
  size: 40_000,
  sizeLeft: 10_000,
  status: 'downloading',
  timeLeft: '9.18:37:39',
  title: 'Some.Show.S02.1080p-GROUP',
  downloadId: 'PACKHASH',
  episode: { seasonNumber, episodeNumber, absoluteEpisodeNumber: 99, id: 7001 },
  ...fields,
});

describe('redactDownloads', () => {
  it('projects each track without the release name, the client hash, or the service id', () => {
    const downloads = redactDownloads({
      downloadStatus: [DOWNLOADING_MOVIE],
      downloadStatus4k: [{ ...DOWNLOADING_MOVIE, status: 'paused', sizeLeft: 0 }],
    });

    const shared = {
      sizeBytes: 6474029536,
      timeLeft: '00:02:56',
      estimatedCompletionTime: '2026-12-18T11:18:56.000Z',
    };
    expect(downloads).toEqual({
      downloads: [{ ...shared, status: 'downloading', percent: 77.9, sizeLeftBytes: 1430241280 }],
      downloads4k: [{ ...shared, status: 'paused', percent: 100, sizeLeftBytes: 0 }],
    });
  });

  it.each([
    ['no media', undefined],
    ['no download fields', { status: 3 }],
    ['idle lists', { downloadStatus: [], downloadStatus4k: [] }],
    ['a null list', { downloadStatus: null } as unknown as RawMediaInfo],
  ])('omits both tracks for %s', (_case, media) => {
    expect(redactDownloads(media)).toEqual({});
  });

  it('merges a season pack into one entry, counting its size once', () => {
    const { downloads } = redactDownloads({
      downloadStatus: [packItem(2, 3), packItem(2, 1), packItem(2, 2)],
    });
    expect(downloads).toEqual([
      {
        status: 'downloading',
        percent: 75,
        sizeBytes: 40_000,
        sizeLeftBytes: 10_000,
        timeLeft: '9.18:37:39',
        episodes: [
          { seasonNumber: 2, episodeNumber: 1 },
          { seasonNumber: 2, episodeNumber: 2 },
          { seasonNumber: 2, episodeNumber: 3 },
        ],
      },
    ]);
  });

  it('merges by release name when no downloadId is sent, as on Overseerr', () => {
    const { downloads } = redactDownloads({
      downloadStatus: [
        packItem(2, 1, { downloadId: undefined }),
        packItem(2, 2, { downloadId: undefined }),
        packItem(3, 1, { downloadId: undefined, title: 'Some.Show.S03E01-GROUP' }),
      ],
    });
    expect(downloads?.map((d) => d.episodes)).toEqual([
      [
        { seasonNumber: 2, episodeNumber: 1 },
        { seasonNumber: 2, episodeNumber: 2 },
      ],
      [{ seasonNumber: 3, episodeNumber: 1 }],
    ]);
  });

  it('keeps separate downloads separate, even under one release name', () => {
    const { downloads } = redactDownloads({
      downloadStatus: [packItem(2, 1), packItem(2, 1, { downloadId: 'OTHERHASH' })],
    });
    expect(downloads).toHaveLength(2);
  });

  it('never merges items that name no episode by release name: each is a whole download', () => {
    const regrabbed = { ...DOWNLOADING_MOVIE, downloadId: undefined };
    const { downloads } = redactDownloads({
      downloadStatus: [regrabbed, { ...regrabbed, status: 'warning', sizeLeft: 6474029536 }],
    });
    expect(downloads?.map((d) => [d.status, d.percent])).toEqual([
      ['downloading', 77.9],
      ['warning', 0],
    ]);
  });

  it('never merges items that carry neither key', () => {
    const anonymous = { downloadId: undefined, title: undefined };
    const { downloads } = redactDownloads({
      downloadStatus: [packItem(2, 1, anonymous), packItem(2, 2, anonymous)],
    });
    expect(downloads).toHaveLength(2);
  });

  it('omits what the upstream left out or sent as null', () => {
    const { downloads } = redactDownloads({
      downloadStatus: [
        {
          ...DOWNLOADING_MOVIE,
          estimatedCompletionTime: null,
          timeLeft: undefined,
          episode: undefined,
        },
        { downloadId: 'bare' },
      ],
    });
    expect(downloads).toEqual([
      {
        status: 'downloading',
        percent: 77.9,
        sizeBytes: 6474029536,
        sizeLeftBytes: 1430241280,
      },
      {},
    ]);
  });

  it.each([
    ['one byte short of done', 9_112_215_683, 1, 99.9],
    ['one byte short of a 100 TB pack', 1e14, 1, 99.9],
    ['not started', 1000, 1000, 0],
    ['done, waiting for import', 1000, 0, 100],
    ['an unknown size', 0, 0, undefined],
    ['more left than the size', 1000, 1001, undefined],
    ['negative bytes left', 1000, -1, undefined],
    ['null bytes left', 1000, null, undefined],
  ])('computes percent for %s', (_case, size, sizeLeft, expected) => {
    const item = { size, sizeLeft } as RawDownloadingItem;
    expect(redactDownloads({ downloadStatus: [item] }).downloads?.[0]?.percent).toBe(expected);
  });

  it('omits both sizes while a magnet has no metadata, which Radarr/Sonarr sends as 0 of 0', () => {
    const { downloads } = redactDownloads({
      downloadStatus: [{ downloadId: 'x', status: 'queued', size: 0, sizeLeft: 0 }],
    });
    expect(downloads).toEqual([{ status: 'queued' }]);
  });

  it('drops a value of the wrong type instead of failing the read it rides on', () => {
    const { downloads } = redactDownloads({
      downloadStatus: [
        null,
        {
          status: 3,
          timeLeft: 176,
          estimatedCompletionTime: 1_797_592_736,
          size: '8',
          sizeLeft: 2,
        },
      ],
    } as unknown as RawMediaInfo);
    expect(downloads).toEqual([{}]);
  });
});

/**
 * The fixture behind #13/#16: an approved non-4K request (#45, January) and a
 * newer completed 4K request (#46, March). Seerr's duplicate check blocks a
 * non-4K submit on #45, while the latest request is #46.
 */
const MIXED_REQUESTS: RawMediaInfo = {
  requests: [
    { id: 45, status: 2, is4k: false, createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 46, status: 5, is4k: true, createdAt: '2026-03-01T00:00:00.000Z' },
  ],
};

describe('redactLatestRequest', () => {
  it('reports the newest request at any quality and in any state', () => {
    expect(redactLatestRequest(MIXED_REQUESTS)).toEqual({
      requestId: 46,
      status: { raw: 5, label: 'completed' },
      is4k: true,
    });
  });

  it('picks the most recent request and projects it without requester PII', () => {
    const media: RawMediaInfo = {
      requests: [
        {
          id: 10,
          status: 2,
          is4k: false,
          createdAt: '2026-01-01T00:00:00.000Z',
          requestedBy: LEAKY_USER,
        },
        {
          id: 11,
          status: 1,
          is4k: true,
          createdAt: '2026-02-01T00:00:00.000Z',
          requestedBy: LEAKY_USER,
        },
      ],
    };
    const projected = redactLatestRequest(media);
    expect(projected).toEqual({ requestId: 11, status: { raw: 1, label: 'pending' }, is4k: true });
    assertNoLeaks(projected);
  });

  it('returns undefined when there are no requests', () => {
    expect(redactLatestRequest({})).toBeUndefined();
    expect(redactLatestRequest(undefined)).toBeUndefined();
  });
});

describe('duplicateBlockerId', () => {
  it('names the first same-quality movie request while it still blocks', () => {
    expect(duplicateBlockerId(MIXED_REQUESTS, 'movie', false)).toBe(45);
    // #46 is the only 4K request, and it is completed — Seerr's first-row rule passes it.
    expect(duplicateBlockerId(MIXED_REQUESTS, 'movie', true)).toBeUndefined();
  });

  it.each([
    ['pending', 1, 10],
    ['approved', 2, 10],
    ['failed', 4, 10],
    ['declined', 3, undefined],
    ['completed', 5, undefined],
  ])(
    'a first request that is %s (status %i), beside a newer pending one → %s',
    (_label, status, expected) => {
      const media: RawMediaInfo = {
        requests: [
          { id: 11, status: 1, is4k: false, createdAt: '2026-02-01T00:00:00.000Z' },
          { id: 10, status, is4k: false, createdAt: '2026-01-01T00:00:00.000Z' },
        ],
      };
      expect(duplicateBlockerId(media, 'movie', false)).toBe(expected);
    },
  );

  it('takes the first request by lowest id, not by array position or createdAt', () => {
    const media: RawMediaInfo = {
      requests: [
        { id: 53, status: 2, is4k: false, createdAt: '2026-03-01T00:00:00.000Z' },
        { id: 51, status: 1, is4k: false, createdAt: '2026-02-01T00:00:00.000Z' },
        { id: 55, status: 4, is4k: false, createdAt: '2026-01-01T00:00:00.000Z' },
      ],
    };
    expect(duplicateBlockerId(media, 'movie', false)).toBe(51);
  });

  it('looks only at requests of the submitted quality', () => {
    const media: RawMediaInfo = {
      requests: [
        { id: 40, status: 2, is4k: true },
        { id: 41, status: 3, is4k: false },
        { id: 42, status: 2, is4k: false },
      ],
    };
    // #40 is the lowest id overall, but it is 4K; the non-4K first request #41 is declined.
    expect(duplicateBlockerId(media, 'movie', false)).toBeUndefined();
    expect(duplicateBlockerId(media, 'movie', true)).toBe(40);
  });

  it('counts a request without is4k as non-4K', () => {
    const media: RawMediaInfo = { requests: [{ id: 45, status: 2 }] };
    expect(duplicateBlockerId(media, 'movie', false)).toBe(45);
    expect(duplicateBlockerId(media, 'movie', true)).toBeUndefined();
  });

  it.each([
    ['no status', undefined],
    ['an unrecognized status', 9],
  ])(
    'names none when the first request has %s, without falling through to the next',
    (_case, status) => {
      const media: RawMediaInfo = {
        requests: [
          { id: 11, status: 2, is4k: false },
          { id: 10, is4k: false, ...(status === undefined ? {} : { status }) },
        ],
      };
      expect(duplicateBlockerId(media, 'movie', false)).toBeUndefined();
    },
  );

  it('never names an ordinary request for TV, where only the auto-request rule refuses', () => {
    expect(duplicateBlockerId(MIXED_REQUESTS, 'tv', false)).toBeUndefined();
    expect(duplicateBlockerId({ requests: [{ id: 70, status: 1 }] }, 'tv', false)).toBeUndefined();
  });

  /**
   * Seerr's second rule refuses a title the API key's account (user 1) already holds an
   * auto-request for at that quality, in any request state, for movies and TV alike.
   */
  describe('the auto-request rule', () => {
    const auto = (id: number, fields: Partial<RawMediaRequest> = {}): RawMediaRequest => ({
      id,
      status: 5,
      is4k: false,
      isAutoRequest: true,
      requestedBy: { id: 1 },
      ...fields,
    });

    it.each(['movie', 'tv'] as const)('names the lowest-id auto-request of a %s', (mediaType) => {
      const media: RawMediaInfo = { status: 5, requests: [auto(92), auto(90), auto(91)] };
      expect(duplicateBlockerId(media, mediaType, false)).toBe(90);
    });

    it.each([
      ['another user', auto(80, { requestedBy: { id: 2 } })],
      ['no requester', { id: 80, status: 5, is4k: false, isAutoRequest: true }],
      ['the other quality', auto(80, { is4k: true })],
      ['isAutoRequest false', auto(80, { isAutoRequest: false })],
      ['no isAutoRequest', { id: 80, status: 5, is4k: false, requestedBy: { id: 1 } }],
    ])('passes over a lower-id request with %s', (_case, other) => {
      expect(duplicateBlockerId({ requests: [other, auto(90)] }, 'tv', false)).toBe(90);
      expect(duplicateBlockerId({ requests: [other] }, 'tv', false)).toBeUndefined();
    });

    it.each([
      ['non-4K media deleted (7)', { status: 7, status4k: 5 }, false, undefined],
      ['4K media deleted (7)', { status: 5, status4k: 7 }, true, undefined],
      ['the other track deleted, non-4K submit', { status: 5, status4k: 7 }, false, 90],
      ['the other track deleted, 4K submit', { status: 7, status4k: 5 }, true, 91],
      ['a raw 6, which no flavor exempts', { status: 6, status4k: 1 }, false, 90],
    ])('%s', (_case, statuses, is4k, expected) => {
      const media: RawMediaInfo = { ...statuses, requests: [auto(90), auto(91, { is4k: true })] };
      expect(duplicateBlockerId(media, 'tv', is4k)).toBe(expected);
    });

    it('yields to the movie rule while the first same-quality request still blocks', () => {
      const media: RawMediaInfo = {
        requests: [auto(90), { id: 40, status: 2, is4k: false, requestedBy: { id: 3 } }],
      };
      expect(duplicateBlockerId(media, 'movie', false)).toBe(40);
      expect(duplicateBlockerId(media, 'tv', false)).toBe(90);
    });

    it('names a movie auto-request when the first same-quality request no longer blocks', () => {
      const media: RawMediaInfo = {
        requests: [{ id: 40, status: 3, is4k: false, requestedBy: { id: 3 } }, auto(90)],
      };
      expect(duplicateBlockerId(media, 'movie', false)).toBe(90);
    });
  });

  it('returns undefined when there are no requests', () => {
    expect(duplicateBlockerId({}, 'movie', false)).toBeUndefined();
    expect(duplicateBlockerId({ requests: [] }, 'movie', false)).toBeUndefined();
    expect(duplicateBlockerId(undefined, 'movie', true)).toBeUndefined();
  });
});

describe('redactRootFolder', () => {
  it('omits the folder entirely when includePaths is false (path is operator-private)', () => {
    expect(
      redactRootFolder({ id: 1, path: '/media/Movies', freeSpace: 123 }, false),
    ).toBeUndefined();
  });

  it('surfaces path + freeSpace only when includePaths is true', () => {
    expect(redactRootFolder({ id: 1, path: '/media/Movies', freeSpace: 123 }, true)).toEqual({
      path: '/media/Movies',
      freeSpace: 123,
    });
  });
});

describe('projectRequestDetail — full request redaction (requestedBy AND modifiedBy)', () => {
  const leakyRequest: RawMediaRequest = {
    id: 45,
    type: 'movie',
    status: 2,
    is4k: false,
    seasons: [],
    profileName: null,
    serverId: 0,
    rootFolder: '/media/Movies',
    languageProfileId: null,
    createdAt: '2026-06-08T10:50:48.000Z',
    updatedAt: '2026-06-08T10:50:48.000Z',
    requestedBy: LEAKY_USER,
    modifiedBy: { ...LEAKY_USER, id: 1 },
    media: {
      tmdbId: 1275779,
      status: 3,
      status4k: 1,
      serviceUrl: 'http://203.0.113.10:3106/movie/abc',
      jellyfinMediaId: 'jf-media-XYZ',
    },
  };

  it('projects to a redacted detail with no PII from requestedBy or modifiedBy', () => {
    const detail = projectRequestDetail(leakyRequest);
    expect(detail.requestId).toBe(45);
    expect(detail.mediaType).toBe('movie');
    expect(detail.requestStatus).toEqual({ raw: 2, label: 'approved' });
    expect(detail.requestedBy).toEqual({ id: 1, displayName: 'mediauser' });
    expect(detail.routing).toEqual({ serverId: 0, is4k: false });
    expect(detail.tmdbId).toBe(1275779);
    // rootFolder (a filesystem path) is NOT projected into the detail at all.
    expect(JSON.stringify(detail)).not.toContain('/media/Movies');
    assertNoLeaks(detail);
  });

  it('maps the raw `type` field (not mediaType) to the output mediaType', () => {
    expect(projectRequestDetail({ ...leakyRequest, type: 'tv' }).mediaType).toBe('tv');
    expect(projectRequestDetail({ ...leakyRequest, type: 'movie' }).mediaType).toBe('movie');
  });

  it('omits profileName from routing when null (absent at the single-request endpoint)', () => {
    const detail = projectRequestDetail(leakyRequest);
    expect(detail.routing.profileName).toBeUndefined();
  });
});

describe('projectRequestDetail — stateGuidance follows the resolution that was requested', () => {
  /** An approved 4K request: the 4K copy is downloading while the non-4K pipeline is untouched. */
  const fourKRequest: RawMediaRequest = {
    id: 47,
    type: 'movie',
    status: 2,
    is4k: true,
    createdAt: '2026-06-08T10:50:48.000Z',
    updatedAt: '2026-06-08T10:50:48.000Z',
    requestedBy: LEAKY_USER,
    media: { tmdbId: 1275779, status: 1, status4k: 3 },
  };

  it('reads status4k for an is4k request instead of the unknown non-4K status', () => {
    const detail = projectRequestDetail({
      ...fourKRequest,
      media: { ...fourKRequest.media, downloadStatus4k: [DOWNLOADING_MOVIE] },
    });
    expect(detail.mediaStatus).toEqual({ raw: 1, label: 'unknown' });
    expect(detail.mediaStatus4k).toEqual({ raw: 3, label: 'processing' });
    expect(detail.stateGuidance).toBe(
      'Approved, and Radarr/Sonarr has this title in its queue. downloads4k shows the state and progress.',
    );
  });

  it('reads status for a non-4K request even when status4k is further along', () => {
    const detail = projectRequestDetail({ ...fourKRequest, id: 48, is4k: false });
    expect(detail.stateGuidance).toContain('no download has started');
  });

  it('falls back to status when an is4k request carries no status4k', () => {
    const detail = projectRequestDetail({
      ...fourKRequest,
      media: { tmdbId: 1275779, status: 5 },
    });
    expect(detail.mediaStatus4k).toBeUndefined();
    expect(detail.stateGuidance).toBe('Media is available to watch.');
  });
});

describe('projectRequestDetail — stateGuidance reads the queue', () => {
  const NO_DOWNLOAD =
    'Seerr shows no download for this request, which is normal while no release has been found or an imported file waits for the next library scan. Seerr reads only the first 10 queue records of each service, so a download can also be missing here.';
  const IN_QUEUE =
    'Approved, and Radarr/Sonarr has this title in its queue. downloads shows the state and progress.';

  const approved = (
    media: RawMediaInfo,
    fields: Partial<RawMediaRequest> = {},
  ): RawMediaRequest => ({ id: 60, type: 'movie', status: 2, media, ...fields });
  const guidance = (raw: RawMediaRequest) => projectRequestDetail(raw).stateGuidance;

  it.each([
    ['unknown', 1],
    ['pending', 2],
    ['processing', 3],
    ['deleted', 7],
  ])('points at the queue for an approved request whose media is %s', (_label, status) => {
    expect(guidance(approved({ status, downloadStatus: [DOWNLOADING_MOVIE] }))).toBe(IN_QUEUE);
  });

  it.each([2, 3])(
    'says no download is normal for media status %i, and never claims one',
    (status) => {
      const text = guidance(approved({ status, downloadStatus: [] }));
      expect(text).toBe(`Approved. ${NO_DOWNLOAD}`);
      expect(text).not.toContain('downloading');
    },
  );

  it('splits partially available by whether the queue holds anything', () => {
    expect(guidance(approved({ status: 4, downloadStatus: [DOWNLOADING_MOVIE] }))).toBe(
      'Some of this title is available, and Radarr/Sonarr has more in its queue. downloads shows the state and progress.',
    );
    expect(guidance(approved({ status: 4 }))).toBe(
      `Approved, and some of this title is available. ${NO_DOWNLOAD}`,
    );
  });

  it('reads only the track the request was made for', () => {
    const media: RawMediaInfo = {
      status: 3,
      status4k: 3,
      downloadStatus: [DOWNLOADING_MOVIE],
      downloadStatus4k: [],
    };
    expect(guidance(approved(media))).toBe(IN_QUEUE);
    expect(guidance(approved(media, { is4k: true }))).toBe(`Approved. ${NO_DOWNLOAD}`);
  });

  it('ignores downloads for seasons the request does not cover, and still returns them', () => {
    const media: RawMediaInfo = { status: 3, downloadStatus: [packItem(2, 1), packItem(2, 2)] };
    const forSeason = (seasonNumber: number) =>
      approved(media, { type: 'tv', seasons: [{ seasonNumber }] });

    expect(guidance(forSeason(2))).toBe(IN_QUEUE);
    expect(guidance(forSeason(1))).toBe(`Approved. ${NO_DOWNLOAD}`);
    expect(projectRequestDetail(forSeason(1)).downloads).toHaveLength(1);
  });

  it('counts a TV item that names no episode, since its season is unknown', () => {
    const media: RawMediaInfo = {
      status: 3,
      downloadStatus: [packItem(2, 1, { episode: undefined })],
    };
    expect(guidance(approved(media, { type: 'tv', seasons: [1] }))).toBe(IN_QUEUE);
  });

  it.each([
    ['pending', 1, 'Awaiting approval'],
    ['declined', 3, 'declined'],
    ['failed', 4, 'failed in Seerr'],
    ['completed', 5, 'complete'],
  ])('leaves a %s request to its own hint even with a queue item', (_label, status, expected) => {
    const raw = approved({ status: 3, downloadStatus: [DOWNLOADING_MOVIE] }, { status });
    expect(guidance(raw)).toContain(expected);
  });

  it('says a pending request already has a download, not that approval must come first', () => {
    const pending = (media: RawMediaInfo, fields: Partial<RawMediaRequest> = {}) =>
      guidance(approved(media, { status: 1, ...fields }));
    const media: RawMediaInfo = { status: 3, downloadStatus: [packItem(2, 1)] };

    expect(pending(media, { type: 'tv', seasons: [2] })).toBe(
      'Awaiting approval in Seerr, though Radarr/Sonarr already has this title in its queue. downloads shows the state and progress.',
    );
    expect(pending(media, { type: 'tv', seasons: [1] })).toBe(
      'Awaiting approval in Seerr. An operator must approve it before it downloads.',
    );
  });

  /** `seerr_list_requests` with filter "deleted" returns the deleted rows. */
  it.each([
    [
      'Seerr deleted',
      7,
      'seerr',
      'This request completed, but the media has since been deleted. Request it again only if it should come back.',
    ],
    [
      'Overseerr deleted',
      6,
      'overseerr',
      'This request completed, but the media has since been deleted. Request it again only if it should come back.',
    ],
    [
      'Seerr blocklisted',
      6,
      'seerr',
      'This request completed, but the title has since been blocklisted, so Seerr refuses new requests for it.',
    ],
    [
      'an unestablished 6',
      6,
      undefined,
      'This request completed, but the title has since been deleted or blocklisted. Request it again only if it should come back; Seerr refuses a blocklisted title.',
    ],
  ] as const)(
    'never calls a completed request watchable once its media reads %s',
    (_case, status, flavor, expected) => {
      const raw = approved({ status }, { status: 5 });
      expect(projectRequestDetail(raw, flavor).stateGuidance).toBe(expected);
    },
  );

  it('keeps available media reading as available while an upgrade downloads', () => {
    expect(guidance(approved({ status: 5, downloadStatus: [DOWNLOADING_MOVIE] }))).toBe(
      'Media is available to watch.',
    );
  });
});
