/**
 * Response shapes of the old Next.js turf routes (kept so the web app works unchanged).
 * Built from the raw stored document with the same defaults the old code applied.
 */

/** `x` as an array: arrays stay, a single value becomes [x], missing becomes []. */
const asList = (value) => (Array.isArray(value) ? value : value ? [value] : []);

/** GET /api/turfs, GET /api/turfs/:id: the whole stored document plus ownerName. */
export function turfWithOwnerName(turf, ownerName) {
  const { hellotickApiKey: _secret, ...data } = turf.raw; // never return the partner API key
  return { id: turf.id, ...data, ownerName };
}

/** Firestore GeoPoint -> { lat, lng }, or null when the turf has no location. */
function latLng(point) {
  const lat = point?.latitude ?? point?._latitude;
  const lng = point?.longitude ?? point?._longitude;
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

const listingFields = (turf) => {
  const d = turf.raw;
  return {
    id: turf.id,
    name: d.name || '',
    address: d.address || '',
    city: d.city || '',
    imageurl: d.imageurl || '',
    // Always numbers: one production turf stores its price as text ("600"), which breaks typed
    // clients (the Android app).
    rating: turf.rating ?? 0,
    price: turf.price ?? 0,
    active: d.active !== false,
    sport: asList(d.sport),
    formats: asList(d.formats),
    amenities: asList(d.amenities),
    availability: d.availability || 'Open Now',
    coordinates: d.coordinates || '',
    // For distance sorting and maps (web Explore, Android). null when not set.
    location: latLng(d.location),
  };
};

/** GET /api/turfs/:turfId/public: what the turf details page shows, without any bookings. */
export function publicTurf(turf) {
  return listingFields(turf);
}

/** GET /api/turfs/browse item */
export function browseItem(turf, { availableSlotsToday, totalSlots }) {
  return { ...listingFields(turf), availableSlotsToday, totalSlots };
}

/** GET /api/turfs/popular item */
export function popularItem(turf, { totalBookings, slotCounts }) {
  return {
    ...listingFields(turf),
    totalBookings,
    totalBookingAmount: 0,
    totalCommission: 0,
    totalPayout: 0,
    avgBookingPrice: 0,
    slots: Object.keys(slotCounts).sort(),
    bookedSlots: slotCounts,
  };
}
