import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { settingsStore } from '../config/index.js';
import { closeDb, initDb } from '../db/index.js';
import { StremThruService } from './stremthru.js';
import type { PlaybackInfo } from './base.js';

const DOWNLOAD_URL = 'http://prowlarr:9696/1/download?apikey=k&link=l';
const TRACKER = 'https://tracker.example/PASSKEY/announce';

type Sent = { magnet?: string; torrent?: unknown };

/** What a service is asked to add when an uncached torrent is played through it. */
async function sentAtPlay(
  serviceName: 'torbox' | 'qbittorrent',
  hash: string,
  info: { private?: boolean; placeholderHash?: boolean }
): Promise<Sent> {
  const service = new StremThruService({
    serviceName,
    stremthru: { baseUrl: 'http://stremthru', store: serviceName, token: 't' },
    capabilities: { torrents: true, usenet: false },
    cacheAndPlayOptions: { pollingInterval: 1, maxWaitTime: 1 },
  } as ConstructorParameters<typeof StremThruService>[0]);
  let sent: Sent | undefined;
  (service as any).stremthru = {
    store: {
      addMagnet: async (input: Sent) => {
        sent = input;
        return { data: { id: '1', status: 'queued', hash, files: [] } };
      },
    },
  };
  await service.resolve(
    {
      type: 'torrent',
      hash,
      title: 'Title',
      downloadUrl: DOWNLOAD_URL,
      sources: [TRACKER],
      filename: 'file.mkv',
      ...info,
    } as PlaybackInfo,
    'file.mkv',
    false
  );
  assert.ok(sent, 'nothing was added');
  return sent;
}

describe('private torrents at play', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'aio-test-'));
    await initDb(`sqlite://${path.join(dir, 'db.sqlite')}`);
    await settingsStore.initialise();
  });
  after(async () => {
    await closeDb();
    await rm(dir, { recursive: true, force: true });
  });

  it('gives a debrid service no .torrent and no announce URL of a private torrent', async () => {
    const sent = await sentAtPlay('torbox', 'a'.repeat(40), { private: true });
    assert.equal(sent.torrent, undefined);
    assert.ok(sent.magnet && !sent.magnet.includes('PASSKEY'));
  });

  it('treats a torrent of unknown privacy as private', async () => {
    const sent = await sentAtPlay('torbox', 'b'.repeat(40), {});
    assert.equal(sent.torrent, undefined);
    assert.ok(sent.magnet && !sent.magnet.includes('PASSKEY'));
  });

  it('gives qBittorrent the download URL of a private torrent', async () => {
    const sent = await sentAtPlay('qbittorrent', 'c'.repeat(40), {
      private: true,
      placeholderHash: true,
    });
    assert.equal(sent.torrent, DOWNLOAD_URL);
  });
});
