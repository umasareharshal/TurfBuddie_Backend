/**
 * What each audience sees of a coach, plus listing filters and ranking. Pure functions: the
 * service loads sports, cities and turfs once and passes them in as `ctx`.
 *
 *   cardView    coach list ("Top coaches near you")
 *   publicView  coach profile page (anyone)
 *   ownView     the coach's own profile (status, contact, ID type)
 *   adminView   everything except the ID file itself
 *
 * @typedef {{ sports: Map<string, object>, cities: Map<string, object>,
 *             turfs: Map<string, object> }} ViewContext  turfs: active turfs only
 */
import { VENUE_TYPES, slugify } from './coaching.model.js';
import { ownSlotView, trialSummary } from './trial-slots.js';

/** "Rohan Kulkarni" -> "RK", "Sneha" -> "S". */
export function initials(name) {
  const words = String(name ?? '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return '';
  const first = words[0][0];
  const last = words.length > 1 ? words[words.length - 1][0] : '';
  return (first + last).toUpperCase();
}

/** Active sports of the coach, in the coach's order. */
const sportsOf = (coach, ctx) =>
  coach.sportIds
    .map((id) => ctx.sports.get(id))
    .filter((s) => s && s.active !== false)
    .map((s) => ({ id: s.id, name: s.name }));

const cityOf = (coach, ctx) => {
  const city = ctx.cities.get(coach.cityId);
  return { id: coach.cityId, name: city?.name ?? null };
};

/** Stable key of a venue, used to pick it when booking a trial ("turf:<id>", "other:<slug>"). */
export const venueKey = (v) =>
  v.type === VENUE_TYPES.TURF ? `turf:${v.turfId}` : `other:${slugify(v.name)}`;

/** Venues for display: TurfBuddie turfs that are no longer active are left out. */
export function venuesOf(coach, ctx) {
  return coach.venues.flatMap((v) => {
    if (v.type !== VENUE_TYPES.TURF) {
      return [
        {
          key: venueKey(v),
          type: VENUE_TYPES.OTHER,
          name: v.name,
          address: v.address || null,
          area: v.area,
        },
      ];
    }
    const turf = ctx.turfs.get(v.turfId);
    if (!turf) return [];
    return [
      {
        key: venueKey(v),
        type: VENUE_TYPES.TURF,
        turfId: v.turfId,
        name: turf.raw?.name ?? null,
        address: turf.raw?.address ?? null,
        area: turf.raw?.area ?? null,
      },
    ];
  });
}

/** Sports and the coach's venues by key, for trial slot views. */
export const slotContext = (coach, ctx) => ({
  sports: ctx.sports,
  venues: new Map(venuesOf(coach, ctx).map((v) => [v.key, v])),
});

const prices = (coach) =>
  coach.prices
    .map(({ mode, format, pricePerMonth }) => ({ mode, format, pricePerMonth }))
    .sort((a, b) => a.pricePerMonth - b.pricePerMonth);

/** @param {ViewContext} ctx */
export function cardView(coach, ctx) {
  return {
    id: coach.id,
    name: coach.name,
    initials: initials(coach.name),
    photoUrl: coach.photoUrl ?? null,
    sports: sportsOf(coach, ctx),
    experienceYears: coach.experienceYears ?? 0,
    gender: coach.gender,
    modes: coach.modes,
    ageGroups: coach.ageGroups,
    city: cityOf(coach, ctx),
    area: coach.area,
    // The list shows the trial price (not the monthly price): the lowest of the coach's trial
    // slots, e.g. { available: true, priceFrom: 199, priceLabel: 'From ₹199' } or 'Free'.
    trial: trialSummary(coach),
    featured: coach.featured === true,
  };
}

/** @param {ViewContext} ctx */
export function publicView(coach, ctx) {
  const home = coach.modes.includes('home');
  return {
    ...cardView(coach, ctx),
    bio: coach.bio ?? '',
    languages: coach.languages,
    venues: venuesOf(coach, ctx),
    homeWholeCity: home && coach.homeWholeCity === true,
    homeAreas: home ? coach.homeAreas : [],
    prices: prices(coach),
    // The bookable dates and slots: GET /api/coaches/:coachId/trial-times.
  };
}

/** @param {ViewContext} ctx */
export function ownView(coach, ctx) {
  return {
    ...publicView(coach, ctx),
    status: coach.status,
    email: coach.email,
    phone: coach.phone,
    rejectionReason: coach.rejectionReason ?? null,
    suspendedReason: coach.suspendedReason ?? null,
    // Weekly working hours: one-to-one plan classes are picked inside them.
    availability: coach.availability,
    trialSlots: coach.trialSlots.map((slot) => ownSlotView(slot, slotContext(coach, ctx))),
    verification: {
      idType: coach.idType,
      idLast4: coach.idLast4,
      verified: Boolean(coach.verifiedAt),
    },
    createdAt: coach.createdAt,
    updatedAt: coach.updatedAt,
  };
}

/** @param {ViewContext} ctx */
export function adminView(coach, ctx) {
  return {
    ...ownView(coach, ctx),
    uid: coach.uid ?? null,
    source: coach.source,
    createdBy: coach.createdBy ?? null,
    featuredRank: coach.featuredRank ?? null,
    // Raw sport ids too, so admins see sports that were deactivated.
    sportIds: coach.sportIds,
    idDocument: {
      available: Boolean(coach.idDocPath),
      uploadedAt: coach.idDocUploadedAt ?? null,
      deleteAfter: coach.idDocDeleteAfter ?? null,
      deletedAt: coach.idDocDeletedAt ?? null,
    },
    consentAt: coach.consentAt ?? null,
    verifiedBy: coach.verifiedBy ?? null,
    verifiedAt: coach.verifiedAt ?? null,
    approvedAt: coach.approvedAt ?? null,
  };
}

// ---------------------------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------------------------

/** Whether the coach teaches in this area (base area, @Home coverage or a venue there). */
export function servesArea(coach, area, ctx) {
  const target = slugify(area);
  if (!target) return false;
  if (slugify(coach.area) === target) return true;
  if (coach.modes.includes('home')) {
    if (coach.homeWholeCity) return true;
    if (coach.homeAreas.some((a) => slugify(a) === target)) return true;
  }
  return venuesOf(coach, ctx).some((v) => slugify(v.area) === target);
}

/** Text the search box matches: name, sports, areas and venue names. */
function searchText(coach, ctx) {
  return [
    coach.name,
    ...sportsOf(coach, ctx).map((s) => s.name),
    coach.area,
    ...coach.homeAreas,
    ...venuesOf(coach, ctx).flatMap((v) => [v.name, v.area]),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

/**
 * @param {{ sport?: string, mode?: string, ageGroup?: string, gender?: string, q?: string }} f
 *   sport: sport id
 */
export function matchesFilters(coach, f, ctx) {
  const sports = sportsOf(coach, ctx);
  if (!sports.length) return false; // every sport of this coach was deactivated
  if (f.sport && !sports.some((s) => s.id === f.sport)) return false;
  if (f.mode && !coach.modes.includes(f.mode)) return false;
  if (f.ageGroup && !coach.ageGroups.includes(f.ageGroup)) return false;
  if (f.gender && coach.gender !== f.gender) return false;
  if (f.q) {
    const haystack = searchText(coach, ctx);
    const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.every((w) => haystack.includes(w))) return false;
  }
  return true;
}

/**
 * "Top coaches near you": featured first (by featuredRank, then the rest), then coaches who
 * teach in the user's area, then more experience, then name.
 */
export function rankCoaches(coaches, { area } = {}, ctx) {
  const rank = (c) => (c.featured ? (c.featuredRank ?? Number.MAX_SAFE_INTEGER) : null);
  return [...coaches]
    .map((coach) => ({ coach, inArea: area ? servesArea(coach, area, ctx) : false }))
    .sort((a, b) => {
      const fa = a.coach.featured === true;
      const fb = b.coach.featured === true;
      if (fa !== fb) return fa ? -1 : 1;
      if (fa && rank(a.coach) !== rank(b.coach)) return rank(a.coach) - rank(b.coach);
      if (a.inArea !== b.inArea) return a.inArea ? -1 : 1;
      const exp = (b.coach.experienceYears ?? 0) - (a.coach.experienceYears ?? 0);
      if (exp) return exp;
      return (a.coach.name ?? '').localeCompare(b.coach.name ?? '');
    })
    .map(({ coach }) => coach);
}
