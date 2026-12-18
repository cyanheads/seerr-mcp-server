/**
 * @fileoverview Tests for telling Overseerr from Seerr/Jellyseerr. Headline: media
 * status 6 means deleted on Overseerr and blocklisted elsewhere, and only the public
 * settings say which one is answering. Covers: the settings shapes each flavor sends,
 * the read being skipped unless a payload holds a 6 on either quality track, the
 * single attempt a failed read gets, and a caller's cancellation passing through.
 * @module tests/services/seerr/flavor.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { flavorOf, resolveFlavor } from '@/services/seerr/flavor.js';
import type { SeerrService } from '@/services/seerr/seerr-service.js';

/** A SeerrService stand-in exposing only the settings read. */
const withSettings = (getPublicSettings: SeerrService['getPublicSettings']) =>
  ({ getPublicSettings }) as unknown as SeerrService;

describe('flavorOf', () => {
  it.each([
    ['Seerr or Jellyseerr on Plex', { initialized: true, mediaServerType: 1 }, 'seerr'],
    ['Seerr or Jellyseerr on Jellyfin', { initialized: true, mediaServerType: 2 }, 'seerr'],
    ['Jellyseerr before setup picks a server', { initialized: false, mediaServerType: 4 }, 'seerr'],
    ['Overseerr', { initialized: true }, 'overseerr'],
    ['Overseerr before setup', { initialized: false }, 'overseerr'],
    ['settings carrying neither field', { movie4kEnabled: true }, undefined],
    ['empty settings', {}, undefined],
  ])('%s', (_case, settings, expected) => {
    expect(flavorOf(settings)).toBe(expected);
  });
});

describe('resolveFlavor', () => {
  it('reads no settings when no payload holds a status 6', async () => {
    const getPublicSettings = vi.fn(async () => ({ initialized: true }));
    const ctx = createMockContext({ tenantId: 'test' });

    const flavor = await resolveFlavor(
      [undefined, {}, { status: 5, status4k: 1 }, { status: 7 }],
      withSettings(getPublicSettings),
      ctx,
    );

    expect(flavor).toBeUndefined();
    expect(getPublicSettings).not.toHaveBeenCalled();
  });

  it.each([
    ['the non-4K track', { status: 6, status4k: 1 }],
    ['the 4K track', { status: 5, status4k: 6 }],
  ])('reads the settings once when a 6 sits on %s', async (_track, media) => {
    const getPublicSettings = vi.fn(async () => ({ initialized: true }));
    const ctx = createMockContext({ tenantId: 'test' });

    const flavor = await resolveFlavor(
      [{ status: 5 }, media, media],
      withSettings(getPublicSettings),
      ctx,
    );

    expect(flavor).toBe('overseerr');
    expect(getPublicSettings).toHaveBeenCalledTimes(1);
    expect(getPublicSettings).toHaveBeenCalledWith(ctx, { maxRetries: 0 });
  });

  it('leaves the flavor unestablished when the settings read fails, logging only a class', async () => {
    const getPublicSettings = vi.fn(async () => {
      throw new McpError(JsonRpcErrorCode.ServiceUnavailable, 'http://203.0.113.10:5055 is down');
    });
    const ctx = createMockContext({ tenantId: 'test' });

    await expect(
      resolveFlavor([{ status: 6 }], withSettings(getPublicSettings), ctx),
    ).resolves.toBeUndefined();
    const logged = JSON.stringify((ctx.log as unknown as MockContextLogger).calls);
    expect(logged).toContain('Seerr settings read failed');
    expect(logged).not.toContain('203.0.113.10');
  });

  it("rethrows when the caller's own signal aborted the read", async () => {
    const controller = new AbortController();
    const cancelled = new Error('caller went away');
    const getPublicSettings = vi.fn(async () => {
      controller.abort(cancelled);
      throw cancelled;
    });
    const ctx = createMockContext({ tenantId: 'test', signal: controller.signal });

    await expect(resolveFlavor([{ status: 6 }], withSettings(getPublicSettings), ctx)).rejects.toBe(
      cancelled,
    );
  });
});
