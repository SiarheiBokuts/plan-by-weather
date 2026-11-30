import { Injectable, Logger } from '@nestjs/common';
import { Location } from '@prisma/client';
import { Clock } from '../../common/clock';
import { InvalidInputError, LocationNotFoundError } from '../../common/errors';
import { OpenMeteoClient } from '../../infrastructure/open-meteo/client/open-meteo.client';
import { GeocodeResult } from '../../infrastructure/open-meteo/open-meteo.types';
import { AliasKey, LocationsRepository } from '../../infrastructure/database/locations.repository';

const MIN_QUERY_LENGTH = 2;
const MAX_QUERY_LENGTH = 100;
const CANDIDATES = 5;
/** `lastRequestedAt` is refreshed at most this often (see `markRequested`). */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export interface NormalizedQuery {
  /** What we send to the geocoder */
  name: string;
  countryCode?: string;
  /** What is remembered in the alias table: the name in lower case and the country code ("" when none) */
  alias: AliasKey;
}

export function normalizeQuery(city: string, countryCode?: string | null): NormalizedQuery {
  const name = city.trim().replace(/\s+/g, ' ');
  if (name.length < MIN_QUERY_LENGTH) {
    throw new InvalidInputError(`Please enter at least ${MIN_QUERY_LENGTH} characters.`);
  }
  if (name.length > MAX_QUERY_LENGTH) {
    throw new InvalidInputError(`City names are limited to ${MAX_QUERY_LENGTH} characters.`);
  }
  let code: string | undefined;
  if (countryCode !== undefined && countryCode !== null && countryCode.trim() !== '') {
    if (!/^[A-Za-z]{2}$/.test(countryCode.trim())) {
      throw new InvalidInputError('countryCode must be a 2-letter ISO country code, e.g. "US".');
    }
    code = countryCode.trim().toUpperCase();
  }
  return { name, countryCode: code, alias: { name: name.toLowerCase(), countryCode: code ?? '' } };
}

/** Keeps real settlements (GeoNames "PPL*"); drops airports, stations and other features. */
export function onlySettlements(results: GeocodeResult[]): GeocodeResult[] {
  return results.filter((result) => result.featureCode?.startsWith('PPL'));
}

/**
 * BUSINESS LOGIC for finding a city: clean up what the user typed, reuse a place we already know,
 * otherwise geocode once and pick the best real town. Storage is delegated to the repository and
 * the geocoder to the Open-Meteo client.
 */
@Injectable()
export class LocationsService {
  private readonly logger = new Logger(LocationsService.name);

  constructor(
    private readonly repository: LocationsRepository,
    private readonly client: OpenMeteoClient,
    private readonly clock: Clock,
  ) {}

  /** Finds (or geocodes once and stores) the best matching city or town. */
  async resolve(city: string, countryCode?: string | null): Promise<Location> {
    const query = normalizeQuery(city, countryCode);

    const known = await this.repository.findByAlias(query.alias);
    if (known) return this.markRequested(known);

    // TO IMPROVE: a NEW city asked by many clients at the same moment is geocoded once per request
    // (the database stays correct: saveResolved is an upsert that retries once). Harmless, but it
    // wastes Open-Meteo calls. The same Redis lock as in ForecastService.getForecast would fix it
    // (one request geocodes, the others wait and then read the alias). Think first about the lock
    // key: it must be the alias (name + country), not the location id, because the id is not known
    // yet; and two different spellings of one city ("munchen" / "Munich") would still take two
    // locks and geocode twice, which is acceptable.
    const [best] = onlySettlements(await this.client.geocode(query.name, query.countryCode));
    if (!best) throw new LocationNotFoundError(query.name);
    const typed = query.countryCode
      ? `"${query.alias.name}" in ${query.countryCode}`
      : `"${query.alias.name}"`;
    this.logger.log(`New place "${best.name}" (${best.countryCode ?? '?'}) found for ${typed}`);
    return this.repository.saveResolved(best, query.alias, this.clock.now());
  }

  /** Candidate cities for a name, best first. Nothing is stored. */
  async search(city: string, countryCode?: string | null): Promise<GeocodeResult[]> {
    const query = normalizeQuery(city, countryCode);
    const results = await this.client.geocode(query.name, query.countryCode, 10);
    return onlySettlements(results).slice(0, CANDIDATES);
  }

  /**
   * Records when a place was last asked for (at most once an hour, so reads do not become writes).
   * Useful: with `createdAt` it tells which cities nobody uses any more (cleanup) and which are old
   * enough to geocode again. Nothing reads it yet; it must be recorded now, as past requests cannot
   * be recovered later.
   */
  private async markRequested(location: Location): Promise<Location> {
    const now = this.clock.now();
    if (now.getTime() - location.lastRequestedAt.getTime() < TOUCH_INTERVAL_MS) return location;
    return this.repository.touch(location.id, now);
  }
}
