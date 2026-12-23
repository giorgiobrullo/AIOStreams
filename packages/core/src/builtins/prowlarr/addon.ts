import { BaseDebridAddon, BaseDebridConfigSchema } from '../base/debrid.js';
import { z } from 'zod';
import { createLogger, getTimeTakenSincePoint } from '../../utils/index.js';
import { config as appConfig } from '../../config/index.js';
import ProwlarrApi, {
  ProwlarrApiIndexer,
  ProwlarrApiSearchItem,
  ProwlarrApiError,
  ProwlarrApiTagItem,
} from './api.js';
import { ParsedId } from '../../utils/id-parser.js';
import { SearchMetadata } from '../base/debrid.js';
import { Torrent, NZB } from '../../debrid/index.js';
import {
  extractInfoHashFromMagnet,
  extractTrackersFromMagnet,
  validateInfoHash,
} from '../utils/debrid.js';
import {
  createQueryLimit,
  getTitleLanguagesForUrl,
  proxyNzbs,
} from '../utils/general.js';
import { hashNzbUrl, prowlarrNzbHash } from '../../debrid/utils.js';
import { toUnixSeconds, usenetKey } from '../../release-blocklist/index.js';
import { planProwlarrSearches } from './search-plan.js';

export const ProwlarrAddonConfigSchema = BaseDebridConfigSchema.extend({
  url: z.string(),
  apiKey: z.string(),
  indexers: z.array(z.string()),
  tags: z.array(z.string()),
  sources: z.array(z.string()).optional(),
  proxyAuth: z.string().optional(),
});

export type ProwlarrAddonConfig = z.infer<typeof ProwlarrAddonConfigSchema>;

const logger = createLogger('prowlarr');

export class ProwlarrAddon extends BaseDebridAddon<ProwlarrAddonConfig> {
  readonly id = 'prowlarr';
  readonly name = 'Prowlarr';
  readonly version = '1.0.0';
  readonly logger = logger;
  readonly api: ProwlarrApi;

  public static preconfiguredIndexers: ProwlarrApiIndexer[] | undefined;

  private readonly preconfiguredInstance: boolean;
  private readonly indexers: string[] = [];
  private readonly tags: string[] = [];
  private readonly sources: string[] = [];
  constructor(config: ProwlarrAddonConfig, clientIp?: string) {
    super(config, ProwlarrAddonConfigSchema, clientIp);

    this.preconfiguredInstance =
      appConfig.builtins.prowlarr.url === config.url &&
      appConfig.builtins.prowlarr.apiKey === config.apiKey;
    this.indexers = config.indexers.map((x) => x.toLowerCase());
    this.tags = config.tags.map((x) => x.toLowerCase());
    this.sources = (config.sources ?? []).map((x) => x.toLowerCase());
    this.api = new ProwlarrApi({
      baseUrl: config.url,
      apiKey: config.apiKey,
      timeout: appConfig.builtins.prowlarr.searchTimeout,
    });
  }

  public static async fetchpreconfiguredIndexers(): Promise<void> {
    if (this.preconfiguredIndexers) return;
    if (!appConfig.builtins.prowlarr.url || !appConfig.builtins.prowlarr.apiKey)
      return;
    const api = new ProwlarrApi({
      baseUrl: appConfig.builtins.prowlarr.url,
      apiKey: appConfig.builtins.prowlarr.apiKey,
      timeout: 5000,
    });
    const data = await api.indexers();
    logger.debug(`Fetched ${data.length} preconfigured indexers`);
    let filterReasons: Map<string, number> = new Map();

    this.preconfiguredIndexers = data.filter((indexer) => {
      if (!indexer.enable) {
        filterReasons.set(
          'not enabled',
          (filterReasons.get('not enabled') ?? 0) + 1
        );
        return false;
      }
      // if (indexer.protocol !== 'torrent') {
      //   filterReasons.set(
      //     'not torrent protocol',
      //     (filterReasons.get('not torrent protocol') ?? 0) + 1
      //   );
      //   return false;
      // }
      if (appConfig.builtins.prowlarr.indexers?.length) {
        if (
          ![
            indexer.name.toLowerCase(),
            indexer.sortName.toLowerCase(),
            indexer.definitionName.toLowerCase(),
          ].some((x) =>
            appConfig.builtins.prowlarr.indexers
              ?.map((x) => x.toLowerCase())
              .includes(x)
          )
        ) {
          filterReasons.set(
            'not in preconfigured indexers',
            (filterReasons.get('not in preconfigured indexers') ?? 0) + 1
          );
          return false;
        }
      }
      return true;
    });
    logger.debug(
      `Set ${this.preconfiguredIndexers?.length} preconfigured indexers`
    );
    if (filterReasons.size > 0) {
      logger.debug(
        `Filter reasons: ${Array.from(filterReasons.entries())
          .map(([key, value]) => `${key}: ${value}`)
          .join(', ')}`
      );
    }
  }

  /**
   * Get indexers filtered by protocol (torrent or usenet)
   */
  private async getIndexersByProtocol(
    protocol: 'torrent' | 'usenet'
  ): Promise<ProwlarrApiIndexer[]> {
    let availableIndexers: ProwlarrApiIndexer[] = [];
    let chosenTags: number[] = [];

    if (this.preconfiguredInstance && ProwlarrAddon.preconfiguredIndexers) {
      availableIndexers = ProwlarrAddon.preconfiguredIndexers;
    } else {
      try {
        availableIndexers = await this.api.indexers();
      } catch (error) {
        if (error instanceof ProwlarrApiError) {
          throw new Error(
            `Failed to get Prowlarr indexers: ${error.message}: ${error.status} - ${error.statusText}`
          );
        }
        throw new Error(`Failed to get Prowlarr indexers: ${error}`);
      }
    }

    try {
      const tags = await this.api.tags();
      chosenTags = tags
        .filter((tag) => this.tags.includes(tag.label.toLowerCase()))
        .map((tag) => tag.id);
    } catch (error) {
      logger.warn(`Failed to get Prowlarr tags: ${error}`);
    }

    const chosenIndexers = availableIndexers.filter(
      (indexer) =>
        indexer.enable &&
        indexer.protocol === protocol &&
        ((!this.indexers.length && !chosenTags.length) ||
          (chosenTags.length &&
            indexer.tags.some((tag) => chosenTags.includes(tag))) ||
          (this.indexers.length &&
            (this.indexers.includes(indexer.name.toLowerCase()) ||
              this.indexers.includes(indexer.definitionName.toLowerCase()) ||
              this.indexers.includes(indexer.sortName.toLowerCase()))))
    );

    this.logger.info(
      `Chosen ${protocol} indexers: ${chosenIndexers.map((indexer) => indexer.name).join(', ')}`
    );

    return chosenIndexers;
  }

  /**
   * Common search method that performs the actual Prowlarr API search
   * @param protocol - The protocol type ('torrent' or 'usenet')
   * @param parsedId - The parsed content ID
   * @param metadata - Search metadata
   * @returns Array of search results from Prowlarr
   */
  private async performSearch(
    protocol: 'torrent' | 'usenet',
    parsedId: ParsedId,
    metadata: SearchMetadata
  ): Promise<{
    results: ProwlarrApiSearchItem[];
    privateIndexerIds: Set<number>;
  }> {
    if (this.sources.length > 0 && !this.sources.includes(protocol)) {
      return { results: [], privateIndexerIds: new Set() };
    }

    const queryLimit = createQueryLimit();
    const chosenIndexers = await this.getIndexersByProtocol(protocol);

    if (chosenIndexers.length === 0) {
      this.logger.warn(`No ${protocol} indexers available`);
      return { results: [], privateIndexerIds: new Set() };
    }

    const privateIndexerIds = new Set(
      chosenIndexers
        .filter((i) => i.privacy === 'private' || i.privacy === 'semiPrivate')
        .map((i) => i.id)
    );

    const plan = planProwlarrSearches(
      {
        mediaType: parsedId.mediaType,
        season: metadata.season,
        tvdbSeason: metadata.tvdbSeason,
        imdbId: metadata.imdbId,
        tvdbId: metadata.tvdbId,
        isAnime: metadata.isAnime,
        isDateBased: metadata.isDateBased,
      },
      chosenIndexers,
      {
        idSearch: appConfig.builtins.prowlarr.idSearch,
        animeOnlyIndexers: appConfig.builtins.prowlarr.animeIndexers,
      }
    );
    if (plan.skipped.length) {
      this.logger.debug(
        `Not searching ${plan.skipped.map((i) => i.name).join(', ')}: they cannot hold this ${parsedId.mediaType}`
      );
    }
    const queryOptions = {
      titleLanguages: getTitleLanguagesForUrl(this.userData.url, this.id),
      keepApostrophes: true,
    };
    const queries = plan.textIndexers.length
      ? this.buildQueries(parsedId, metadata, queryOptions)
      : [];
    const titleQueries = plan.titleOnlyIndexers.length
      ? [
          ...new Set(
            this.buildQueries(parsedId, metadata, {
              ...queryOptions,
              addSeasonEpisode: false,
            })
          ),
        ]
      : [];
    if (
      queries.length === 0 &&
      titleQueries.length === 0 &&
      plan.idSearches.length === 0
    ) {
      return { results: [], privateIndexerIds };
    }

    // Pass Newznab categories so Prowlarr only queries indexers that support
    // the content type (e.g. PTP won't receive TV queries).
    const categories =
      parsedId.mediaType === 'movie'
        ? [2000] // Movies (all subcategories)
        : parsedId.mediaType === 'series'
          ? [5000] // TV (all subcategories)
          : undefined;

    const search = (
      type: 'search' | 'movie' | 'tvsearch',
      query: string,
      indexers: ProwlarrApiIndexer[]
    ) =>
      queryLimit(async () => {
        const start = Date.now();
        const data = await this.api.search({
          query,
          indexerIds: indexers.map((indexer) => indexer.id),
          categories,
          type,
          limit: 2000,
        });
        this.logger.info(
          `Prowlarr ${protocol} ${type === 'search' ? 'search' : 'ID search'} for ${query} on ${indexers.map((i) => i.name).join(', ')} took ${getTimeTakenSincePoint(start)}`,
          {
            results: data.length,
          }
        );
        return data;
      });
    const searchPromises = [
      ...plan.idSearches.map((s) => search(s.type, s.query, s.indexers)),
      ...queries.map((q) => search('search', q, plan.textIndexers)),
      ...titleQueries.map((q) => search('search', q, plan.titleOnlyIndexers)),
    ];
    const allResults = await Promise.all(searchPromises);
    return { results: allResults.flat(), privateIndexerIds };
  }

  protected async _searchTorrents(parsedId: ParsedId): Promise<Torrent[]> {
    const metadata = await this.getSearchMetadata();
    const { results, privateIndexerIds } = await this.performSearch(
      'torrent',
      parsedId,
      metadata
    );
    if (results.length === 0) return [];

    const seenTorrents = new Set<string>();
    const torrents: Torrent[] = [];

    for (const result of results) {
      const magnetUrl = result.guid?.includes('magnet:')
        ? result.guid
        : undefined;
      const downloadUrl = result.magnetUrl?.startsWith('http')
        ? result.magnetUrl
        : result.downloadUrl;
      const infoHash = validateInfoHash(
        result.infoHash ||
          (magnetUrl ? extractInfoHashFromMagnet(magnetUrl) : undefined)
      );
      if (!infoHash && !downloadUrl) continue;
      if (seenTorrents.has(infoHash ?? downloadUrl!)) continue;
      seenTorrents.add(infoHash ?? downloadUrl!);

      // Always return a concrete boolean so downstream default-deny filters
      // don't misclassify public-indexer results as maybe-private.
      const isPrivate = privateIndexerIds.has(result.indexerId);

      torrents.push({
        hash: infoHash,
        guid: result.guid,
        downloadUrl: downloadUrl,
        sources: magnetUrl ? extractTrackersFromMagnet(magnetUrl) : [],
        seeders: result.seeders,
        title: result.title,
        size: result.size,
        indexer: result.indexer,
        age: result.ageHours >= 0 ? Math.ceil(result.ageHours) : undefined,
        type: 'torrent',
        private: isPrivate,
      });
    }
    return torrents;
  }

  protected async _searchNzbs(parsedId: ParsedId): Promise<NZB[]> {
    const metadata = await this.getSearchMetadata();
    const { results } = await this.performSearch('usenet', parsedId, metadata);
    if (results.length === 0) return [];

    const seenNzbs = new Set<string>();
    const nzbs: NZB[] = [];

    for (const result of results) {
      const nzbUrl = result.downloadUrl ?? result.guid;
      if (!nzbUrl) continue;
      if (seenNzbs.has(nzbUrl)) continue;
      seenNzbs.add(nzbUrl);

      const hash = result.guid
        ? prowlarrNzbHash(nzbUrl, result.indexer, result.guid)
        : hashNzbUrl(nzbUrl);

      const nzb: NZB = {
        hash,
        nzb: nzbUrl,
        age: result.ageHours >= 0 ? Math.ceil(result.ageHours) : undefined,
        title: result.title,
        size: result.size,
        indexer: result.indexer,
        type: 'usenet',
        infoUrl: result.infoUrl,
      };
      const releaseKey = usenetKey(
        result.size,
        null,
        toUnixSeconds(result.publishDate)
      );
      if (releaseKey) nzb.releaseKey = releaseKey;
      nzbs.push(nzb);
    }
    if (this.userData.proxyAuth) {
      await proxyNzbs(nzbs, this.userData.proxyAuth);
    }
    return nzbs;
  }
}
