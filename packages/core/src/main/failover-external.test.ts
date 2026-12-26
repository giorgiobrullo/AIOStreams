import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { settingsStore } from '../config/index.js';
import { closeDb, initDb } from '../db/index.js';
import { resolveExternalTarget, runPlayChain } from './failover.js';
import { buildPlayChain, getPlayChain } from './play-chain.js';
import {
  decodeFallbackKey,
  parsePlaybackUrl,
  PLAYBACK_PATH_PREFIX,
  unwrapExternalPlayback,
} from '../debrid/utils.js';
import type { ParsedStream } from '../db/schemas.js';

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

const HOST = 'https://addon.example';
const stream = (n: number, extra: object = {}) =>
  ({
    id: `s${n}`,
    type: 'debrid',
    url: `${HOST}/play/${n}`,
    filename: `Film ${n}.mkv`,
    service: { id: 'torbox', cached: true },
    addon: { manifestUrl: `${HOST}/manifest.json`, preset: {} },
    ...extra,
  }) as unknown as ParsedStream;
const qbit = {
  url: `https://aio.example${PLAYBACK_PATH_PREFIX}auth/_/info/meta/Film.mkv`,
  type: 'debrid',
  serviceId: 'qbittorrent',
  kind: 'owned',
};
const opts = {
  contentTypes: ['debrid' as const],
  allowCrossType: false,
  maxAttempts: 3,
  parallel: 2,
  staggerMs: 0,
  preferredGraceMs: 0,
  maxWaitMs: 1000,
  includeExternal: true,
  sameReleaseLimit: 2,
  duplicateStaggerMs: 0,
  onlySameReleaseFailover: false,
};
const keyOf = (url: string) =>
  decodeFallbackKey(url.split(PLAYBACK_PATH_PREFIX)[1].split('/')[1])!;

describe('a click on an external debrid link', () => {
  it('is wrapped, and keeps the original link', async () => {
    const streams = [stream(1), stream(2)];
    await buildPlayChain(streams, opts, 'wrap');
    assert.ok(streams[0].url!.includes(`${PLAYBACK_PATH_PREFIX}external/`));
    assert.equal(unwrapExternalPlayback(streams[0].url!), `${HOST}/play/1`);
    assert.equal(parsePlaybackUrl(streams[0].url!), undefined);
    const chain = await getPlayChain(keyOf(streams[0].url!), 'debrid');
    assert.equal(chain!.clicked!.url, `${HOST}/play/1`);
    assert.deepEqual(
      chain!.fallbacks.map((f) => f.url),
      [`${HOST}/play/2`]
    );
  });

  it('is left alone when it needs headers', async () => {
    const streams = [
      stream(1, { requestHeaders: { Referer: HOST } }),
      stream(2),
    ];
    await buildPlayChain(streams, opts, 'headers');
    assert.equal(streams[0].url, `${HOST}/play/1`);
  });

  it('keeps the last attempt for qBittorrent within the cap', async () => {
    const streams = [1, 2, 3, 4, 5, 6].map((n) =>
      stream(n, n === 6 ? { failoverVariants: [qbit] } : {})
    );
    await buildPlayChain(streams, opts, 'reserve');
    const chain = await getPlayChain(keyOf(streams[0].url!), 'debrid');
    assert.equal(chain!.fallbacks.length, 3);
    assert.equal(chain!.fallbacks.at(-1)!.serviceId, 'qbittorrent');
  });
});

describe('a downloading attempt', () => {
  const cfg = {
    parallel: 2,
    staggerMs: 0,
    preferredGraceMs: 0,
    maxWaitMs: 100,
    downloadMaxWaitMs: 1500,
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('has its own deadline', async () => {
    const result = await runPlayChain(
      [
        { resolve: () => Promise.reject(new Error('not cached')) },
        {
          downloads: true,
          resolve: () => wait(300).then(() => 'https://qbit/stream'),
        },
      ],
      cfg
    );
    assert.equal(result.url, 'https://qbit/stream');
  });

  it('still runs when the others hang until the deadline', async () => {
    let aborted = false;
    const result = await runPlayChain(
      [
        {
          resolve: (signal) =>
            new Promise((_, reject) =>
              signal!.addEventListener('abort', () => {
                aborted = true;
                reject(new Error('aborted'));
              })
            ),
        },
        { downloads: true, resolve: () => Promise.resolve('https://qbit/s') },
      ],
      cfg
    );
    assert.equal(result.url, 'https://qbit/s');
    assert.equal(aborted, true);
  });

  it('keeps a download that is not ready in time', async () => {
    let removed = false;
    const result = await runPlayChain(
      [
        { resolve: () => Promise.reject(new Error('not cached')) },
        {
          downloads: true,
          resolve: (signal) => {
            signal!.addEventListener('abort', () => (removed = true));
            return Promise.resolve(undefined);
          },
        },
      ],
      cfg
    );
    assert.equal(result.url, undefined);
    assert.equal(result.error, undefined);
    assert.equal(removed, false);
  });
});

describe('an external link redirecting to its own host', () => {
  let server: Server;
  let base: string;
  before(async () => {
    server = createServer((req, res) => {
      const size = req.url === '/film' ? 5_000_000_000 : 70_000;
      if (req.url === '/film' || req.url === '/error.mp4') {
        res.writeHead(206, {
          'content-type': 'video/mp4',
          'content-range': `bytes 0-0/${size}`,
          'content-length': '1',
        });
        res.end('x');
        return;
      }
      const to = { '/dead': '/error.mp4', '/proxied': '/film' }[req.url!];
      res.writeHead(302, { location: to ?? '/loop' });
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  it('fails on an error video', () =>
    assert.rejects(resolveExternalTarget(`${base}/dead`, {}), /too small/));
  it('plays a film the addon proxies', async () =>
    assert.equal(
      await resolveExternalTarget(`${base}/proxied`, {}),
      `${base}/film`
    ));
  it('gives up on a loop', () =>
    assert.rejects(resolveExternalTarget(`${base}/loop`, {}), /itself/));
});
