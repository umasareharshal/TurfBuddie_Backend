/**
 * Sports and cities for coaching.
 *
 * Sports are configured by admins. Cities are created from what coaches type, cleaned up and
 * matched by slug, so "Nagpur", " nagpur" and "NAGPUR" are one city. Admins can rename cities
 * and merge duplicates; a merged city's slug is kept as an alias, so typing it again finds the
 * surviving city.
 */
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, NotFoundError } from '#src/core/errors/index.js';

import { coachesRepository } from './coaches.repository.js';
import { coachingCitiesRepository } from './coaching-cities.repository.js';
import {
  AGE_GROUPS,
  COACH_STATUS,
  GENDERS,
  TEACHING_MODES,
  VENUE_TYPES,
  slugify,
  uniqueNames,
} from './coaching.model.js';
import { coachingSportsRepository } from './coaching-sports.repository.js';

const sportView = (s) => ({
  id: s.id,
  name: s.name,
  active: s.active !== false,
  order: s.order ?? 0,
});

/** Areas a coach works in: base area, @Home areas and areas of other venues. */
export const areasOfCoach = (coach) =>
  uniqueNames([
    coach.area,
    ...(coach.homeAreas ?? []),
    ...(coach.venues ?? []).filter((v) => v.type === VENUE_TYPES.OTHER).map((v) => v.area),
  ]);

export const coachingCatalog = {
  // ---------------------------------------------------------------- sports

  /** @param {{ activeOnly?: boolean }} options */
  async listSports({ activeOnly = false } = {}) {
    const sports = await coachingSportsRepository.list();
    return sports.filter((s) => !activeOnly || s.active !== false).map(sportView);
  },

  /** @returns {Promise<Map<string, object>>} every sport by id (inactive included) */
  async sportsById() {
    return new Map((await coachingSportsRepository.list()).map((s) => [s.id, s]));
  },

  /** Throws unless every id is an active sport. */
  assertActiveSports(ids, sportsById) {
    const bad = ids.filter((id) => sportsById.get(id)?.active === false || !sportsById.has(id));
    if (bad.length) {
      throw new BadRequestError(`Unknown or inactive sport: ${bad.join(', ')}`);
    }
  },

  async createSport({ name, order }) {
    const id = slugify(name);
    if (!id) throw new BadRequestError('Sport name must contain letters or digits.');
    await coachingSportsRepository.create(id, { name, active: true, order });
    return sportView(await coachingSportsRepository.findById(id));
  },

  async updateSport(sportId, patch) {
    if (!(await coachingSportsRepository.findById(sportId))) {
      throw new NotFoundError('Sport not found');
    }
    await coachingSportsRepository.update(sportId, patch);
    return sportView(await coachingSportsRepository.findById(sportId));
  },

  // ---------------------------------------------------------------- cities

  /** @returns {Promise<Map<string, object>>} */
  async citiesById() {
    return new Map((await coachingCitiesRepository.list()).map((c) => [c.id, c]));
  },

  /** City id for a name or id typed by a user, following merged-city aliases. Null if unknown. */
  async findCityId(nameOrId) {
    const slug = slugify(nameOrId);
    if (!slug) return null;
    if (await coachingCitiesRepository.findById(slug)) return slug;
    return (await coachingCitiesRepository.findByAlias(slug))?.id ?? null;
  },

  /**
   * The city for a name typed by a coach or admin, created when it does not exist yet, and
   * records the areas used in it.
   * @returns {Promise<string>} city id
   */
  async resolveCity(name, areas = []) {
    const slug = slugify(name);
    if (!slug) throw new BadRequestError('City must contain letters or digits.');
    const cleanAreas = uniqueNames(areas);
    return runTransaction(async (tx) => {
      const existing = await coachingCitiesRepository.findById(slug, { tx });
      const target = existing ?? (await coachingCitiesRepository.findByAlias(slug, { tx }));
      if (!target) {
        await coachingCitiesRepository.create(
          slug,
          { name, areas: cleanAreas, aliases: [] },
          { tx },
        );
        return slug;
      }
      await coachingCitiesRepository.addAreas(target.id, cleanAreas, { tx });
      return target.id;
    });
  },

  /**
   * Cities for the app's city picker: only cities with at least one approved coach, with the
   * areas those coaches work in.
   */
  async listPublicCities() {
    const [coaches, cities] = await Promise.all([
      coachesRepository.listApproved(),
      this.citiesById(),
    ]);
    const byCity = new Map();
    for (const coach of coaches) {
      if (!cities.has(coach.cityId)) continue;
      const areas = byCity.get(coach.cityId) ?? [];
      areas.push(...areasOfCoach(coach));
      byCity.set(coach.cityId, areas);
    }
    return [...byCity.entries()]
      .map(([id, areas]) => ({
        id,
        name: cities.get(id).name,
        areas: uniqueNames(areas).sort((a, b) => a.localeCompare(b)),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },

  /**
   * Values for the coach list filters (GET /api/coaches): sport ids taught by approved coaches,
   * modes, age groups and genders. Cities and areas come from GET /api/coaching/cities.
   */
  async listFilterValues() {
    const [coaches, sports] = await Promise.all([
      coachesRepository.listApproved(),
      this.listSports({ activeOnly: true }),
    ]);
    const taught = new Set(coaches.flatMap((c) => c.sportIds ?? []));
    return {
      sport: sports.filter((s) => taught.has(s.id)).map((s) => s.id),
      mode: [...TEACHING_MODES],
      ageGroup: [...AGE_GROUPS],
      gender: [...GENDERS],
    };
  },

  /** Every city with its areas and coach counts per status. */
  async listAdminCities() {
    const [coaches, cities] = await Promise.all([
      coachesRepository.listAll(),
      coachingCitiesRepository.list(),
    ]);
    return cities.map((city) => {
      const counts = Object.fromEntries(Object.values(COACH_STATUS).map((s) => [s, 0]));
      for (const coach of coaches) {
        if (coach.cityId === city.id && counts[coach.status] !== undefined)
          counts[coach.status] += 1;
      }
      return {
        id: city.id,
        name: city.name,
        areas: [...city.areas].sort((a, b) => a.localeCompare(b)),
        aliases: city.aliases,
        coachCounts: counts,
      };
    });
  },

  /** Display name only: the id (slug) stays, so coaches keep pointing at the city. */
  async renameCity(cityId, name) {
    if (!(await coachingCitiesRepository.findById(cityId)))
      throw new NotFoundError('City not found');
    await coachingCitiesRepository.update(cityId, { name });
    return (await this.listAdminCities()).find((c) => c.id === cityId);
  },

  /** Moves every coach of `cityId` to `intoCityId`, then deletes `cityId` (kept as an alias). */
  async mergeCity(cityId, intoCityId) {
    if (cityId === intoCityId) throw new BadRequestError('A city cannot be merged into itself.');
    await runTransaction(async (tx) => {
      const [from, into] = await Promise.all([
        coachingCitiesRepository.findById(cityId, { tx }),
        coachingCitiesRepository.findById(intoCityId, { tx }),
      ]);
      if (!from) throw new NotFoundError('City not found');
      if (!into) throw new NotFoundError('Target city not found');
      const coaches = await coachesRepository.listByCity(cityId, { tx });

      for (const coach of coaches) {
        await coachesRepository.update(coach.id, { cityId: intoCityId }, { tx });
      }
      await coachingCitiesRepository.update(
        intoCityId,
        {
          areas: uniqueNames([...into.areas, ...from.areas]),
          aliases: [...new Set([...into.aliases, cityId, ...from.aliases])],
        },
        { tx },
      );
      await coachingCitiesRepository.delete(cityId, { tx });
    });
    return (await this.listAdminCities()).find((c) => c.id === intoCityId);
  },
};
