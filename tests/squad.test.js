import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory fakes: listings by id, user profiles, loyalty credits.
const db = vi.hoisted(() => ({
  listings: new Map(),
  invites: new Map(),
  users: new Map(),
  credits: [],
  pushes: [],
  nextId: 1,
}));

vi.mock('#src/modules/notifications/push-notifications.js', () => ({
  pushNotifications: {
    send: async (event, recipients, message, options) => {
      db.pushes.push({ event, recipients, message, once: options?.once });
      return [];
    },
  },
}));

vi.mock('#src/core/db/transaction.js', () => ({
  runTransaction: async (work) => work({ fake: true }),
}));

vi.mock('#src/modules/squad/squad.repository.js', () => ({
  squadRepository: {
    newId: () => `l${db.nextId++}`,
    findById: async (id) => (db.listings.has(id) ? { ...db.listings.get(id) } : null),
    listActive: async () => [...db.listings.values()].filter((l) => l.status === 'active'),
    listByUser: async (uid) => [...db.listings.values()].filter((l) => l.userId === uid),
    listPickedBy: async (uid) => [...db.listings.values()].filter((l) => l.pickedBy === uid),
    create: async (id, data) => db.listings.set(id, { id, ...data }),
    update: async (id, patch) => db.listings.set(id, { ...db.listings.get(id), ...patch }),
  },
}));

vi.mock('#src/modules/squad/invites.repository.js', () => ({
  invitesRepository: {
    findById: async (id) => (db.invites.has(id) ? { ...db.invites.get(id) } : null),
    listByPlayer: async (uid) => [...db.invites.values()].filter((i) => i.playerUid === uid),
    listByCaptain: async (uid) => [...db.invites.values()].filter((i) => i.captainUid === uid),
    listByListing: async (id) => [...db.invites.values()].filter((i) => i.listingId === id),
    put: async (id, data) => db.invites.set(id, { id, ...data, createdAt: new Date() }),
    update: async (id, patch) => db.invites.set(id, { ...db.invites.get(id), ...patch }),
  },
}));

vi.mock('#src/modules/users/users.repository.js', () => ({
  usersRepository: {
    findById: async (uid) => (db.users.has(uid) ? { id: uid, ...db.users.get(uid) } : null),
    update: async (uid, patch) => db.users.set(uid, { ...db.users.get(uid), ...patch }),
  },
}));

vi.mock('#src/modules/loyalty/loyalty.service.js', () => ({
  loyaltyService: {
    creditSquadPlay: async (playerId, listingId) => {
      db.credits.push({ playerId, listingId });
      return 10;
    },
  },
}));

const { applyOutcome, isOpen, reliabilityOf, whatsappLink, windowProblem } =
  await import('#src/modules/squad/listing.model.js');
const { createListingBody, outcomeBody } = await import('#src/modules/squad/squad.schema.js');
const { squadService } = await import('#src/modules/squad/squad.service.js');
const { fromIst } = await import('#src/modules/coaching/trial-time.js');

const SAT = '2026-12-05';
const NOW = fromIst(SAT, '08:00');
const later = (time) => fromIst(SAT, time);

const PLAYER = { uid: 'p1', phoneNumber: null };
const CAPTAIN = { uid: 'c1', phoneNumber: null };

const body = (overrides = {}) => ({
  sport: 'football',
  city: 'pune',
  date: SAT,
  from: '18:00',
  to: '21:00',
  skillLevel: 'intermediate',
  ...overrides,
});

describe('Fill My Squad rules', () => {
  it('checks the time window', () => {
    expect(windowProblem(later('18:00'), later('21:00'), NOW)).toBeNull();
    expect(windowProblem(later('18:00'), later('17:00'), NOW)).toMatch(/after the start/);
    expect(windowProblem(later('06:00'), later('07:00'), NOW)).toMatch(/already passed/);
    expect(windowProblem(later('06:00'), later('19:00'), NOW)).toMatch(/at most 12 hours/);
    expect(
      windowProblem(fromIst('2026-12-20', '18:00'), fromIst('2026-12-20', '19:00'), NOW),
    ).toMatch(/7 days ahead/);
    expect(windowProblem(null, later('19:00'), NOW)).toMatch(/real date/);
  });

  it('keeps reliability stats and the average rating', () => {
    let stats = applyOutcome(null, 'played', 5);
    stats = applyOutcome(stats, 'played', 4);
    stats = applyOutcome(stats, 'played');
    stats = applyOutcome(stats, 'no_show');
    expect(stats).toEqual({ played: 3, noShows: 1, ratingSum: 9, ratingCount: 2 });
    expect(reliabilityOf(stats)).toEqual({ played: 3, noShows: 1, avgRating: 4.5, ratingCount: 2 });
    expect(reliabilityOf({ played: 'x' })).toEqual({
      played: 0,
      noShows: 0,
      avgRating: null,
      ratingCount: 0,
    });
  });

  it('builds WhatsApp links and knows when a listing is open', () => {
    expect(whatsappLink('+919876543210')).toBe('https://wa.me/919876543210');
    expect(isOpen({ status: 'active', expiresAt: later('09:00') }, NOW)).toBe(true);
    expect(isOpen({ status: 'active', expiresAt: later('07:00') }, NOW)).toBe(false);
    expect(isOpen({ status: 'picked', expiresAt: later('09:00') }, NOW)).toBe(false);
  });

  it('validates request bodies', () => {
    expect(createListingBody.safeParse(body({ area: '' })).success).toBe(true);
    expect(createListingBody.safeParse(body({ skillLevel: 'legend' })).success).toBe(false);
    expect(createListingBody.safeParse(body({ from: '6pm' })).success).toBe(false);
    expect(createListingBody.safeParse(body({ extra: 1 })).success).toBe(false);
    expect(outcomeBody.safeParse({ outcome: 'played', rating: 5 }).success).toBe(true);
    expect(outcomeBody.safeParse({ outcome: 'played', rating: 6 }).success).toBe(false);
    expect(outcomeBody.safeParse({ outcome: 'late' }).success).toBe(false);
  });
});

/** The captain invites the player and the player accepts (the old instant "pick"). */
async function inviteAndAccept(listingId, captain = CAPTAIN) {
  const { invite } = await squadService.invite(captain, listingId, {}, NOW);
  return squadService.acceptInvite('p1', invite.id, NOW);
}

describe('Fill My Squad service', () => {
  beforeEach(() => {
    db.listings.clear();
    db.invites.clear();
    db.users.clear();
    db.credits.length = 0;
    db.pushes.length = 0;
    db.users.set('p1', { name: 'Ravi', phone: '9876543210', squadStats: null });
    db.users.set('c1', { name: 'Captain Amit', phone: '9000000001', squadStats: null });
    db.users.set('p2', { name: 'Sam', phone: '9000000002', squadStats: null });
  });

  it('lists a player with profile name and phone, one open listing per sport', async () => {
    const listing = await squadService.create(PLAYER, body(), NOW);
    expect(listing).toMatchObject({
      name: 'Ravi',
      sport: 'Football',
      city: 'Pune',
      date: SAT,
      from: '18:00',
      to: '21:00',
      status: 'active',
    });
    expect(db.listings.get(listing.id).phone).toBe('+919876543210');

    await expect(squadService.create(PLAYER, body({ sport: 'FOOTBALL' }), NOW)).rejects.toThrow(
      /already listed for Football/,
    );
    // Another sport is fine.
    await expect(
      squadService.create(PLAYER, body({ sport: 'cricket' }), NOW),
    ).resolves.toBeTruthy();
  });

  it('needs a phone number on the profile', async () => {
    db.users.set('p1', { name: 'Ravi', phone: null });
    await expect(squadService.create(PLAYER, body(), NOW)).rejects.toThrow(/phone number/);
    // The phone the user logged in with is enough.
    const withLogin = { uid: 'p1', phoneNumber: '+919111111111' };
    await expect(squadService.create(withLogin, body(), NOW)).resolves.toBeTruthy();
  });

  it('browses other players: filters, hides own and expired listings, shows reliability', async () => {
    await squadService.create(PLAYER, body(), NOW);
    await squadService.create({ uid: 'p2' }, body({ sport: 'cricket', city: 'Mumbai' }), NOW);
    db.users.set('p1', {
      ...db.users.get('p1'),
      squadStats: { played: 4, noShows: 1, ratingSum: 9, ratingCount: 2 },
    });

    const all = await squadService.browse('c1', {}, NOW);
    expect(all.map((l) => l.name).sort()).toEqual(['Ravi', 'Sam']);
    const ravi = all.find((l) => l.name === 'Ravi');
    // Privacy: no phone or WhatsApp while browsing.
    expect(JSON.stringify(all)).not.toContain('9876543210');
    expect(ravi).not.toHaveProperty('phone');
    expect(ravi).not.toHaveProperty('whatsappLink');
    expect(ravi.invite).toBeNull();
    expect(ravi.reliability).toEqual({ played: 4, noShows: 1, avgRating: 4.5, ratingCount: 2 });

    expect(await squadService.browse('c1', { sport: 'Football', city: 'PUNE' }, NOW)).toHaveLength(
      1,
    );
    expect(await squadService.browse('c1', { date: '2026-12-06' }, NOW)).toHaveLength(0);
    expect(await squadService.browse('p1', {}, NOW)).toHaveLength(1); // own listing hidden
    expect(await squadService.browse('c1', {}, fromIst(SAT, '22:00'))).toHaveLength(0); // expired
  });

  it('lets only the owner remove a listing, and only while not picked', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    await expect(squadService.remove('c1', id)).rejects.toThrow(/not your listing/);
    await inviteAndAccept(id);
    await expect(squadService.remove('p1', id)).rejects.toThrow(/already picked you/);
  });

  it('invites without sharing contact; the player sees it in the app with accept / reject', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    await expect(squadService.invite(PLAYER, id, {}, NOW)).rejects.toThrow(
      /cannot invite yourself/,
    );

    const sent = await squadService.invite(CAPTAIN, id, { message: 'Need a keeper' }, NOW);
    expect(sent.created).toBe(true);
    expect(sent.invite).toMatchObject({
      id: `${id}_c1`,
      status: 'pending',
      message: 'Need a keeper',
      contactUnlocked: false,
      player: { name: 'Ravi', phone: null, whatsapp: null, whatsappLink: null },
    });
    expect(sent.listing.invite).toEqual({ id: `${id}_c1`, status: 'pending' });
    expect(JSON.stringify(sent)).not.toContain('9876543210');
    // The listing is still open for others until the player accepts.
    expect(db.listings.get(id).status).toBe('active');
    // Inviting again returns the same pending invite (no second push).
    expect((await squadService.invite(CAPTAIN, id, {}, NOW)).created).toBe(false);
    expect(db.pushes).toEqual([
      {
        event: 'squad_invite',
        recipients: [{ uid: 'p1' }],
        once: `squad_invite_${id}_c1_${NOW.getTime()}`,
        message: {
          title: 'Captain invited you to play ⚽',
          body: 'Football on 2026-12-05, 18:00-21:00. Open Fill My Squad to accept or decline.',
          data: { screen: 'squad_invites', inviteId: `${id}_c1`, listingId: id },
        },
      },
    ]);

    const incoming = await squadService.listIncoming('p1', {}, NOW);
    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({
      id: `${id}_c1`,
      status: 'pending',
      captain: { name: 'Captain Amit' },
      canAccept: true,
      canReject: true,
    });
    expect(await squadService.listIncoming('c1', {}, NOW)).toHaveLength(0);
  });

  it('unlocks phone and WhatsApp only after the player accepts; other invites expire', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    const a = await squadService.invite(CAPTAIN, id, {}, NOW);
    const b = await squadService.invite({ uid: 'p2' }, id, {}, NOW);

    // Only the invited player can answer; others get 404.
    await expect(squadService.acceptInvite('c1', a.invite.id, NOW)).rejects.toThrow(/not found/);
    expect((await squadService.listSent('c1', {}, NOW))[0].player.phone).toBeNull();

    const accepted = await squadService.acceptInvite('p1', a.invite.id, NOW);
    expect(accepted.invite).toMatchObject({ status: 'accepted', canAccept: false });
    expect(db.listings.get(id)).toMatchObject({
      status: 'picked',
      pickedBy: 'c1',
      pickedByName: 'Captain Amit',
    });
    expect(db.invites.get(b.invite.id)).toMatchObject({
      status: 'expired',
      closedReason: 'accepted_other',
    });
    expect(db.pushes.at(-1)).toMatchObject({
      event: 'squad_invite_accepted',
      recipients: [{ uid: 'c1' }],
      message: { title: 'Ravi accepted your invite ✅' },
    });

    const [mine] = await squadService.listSent('c1', {}, NOW);
    expect(mine).toMatchObject({
      status: 'accepted',
      contactUnlocked: true,
      player: {
        name: 'Ravi',
        phone: '+919876543210',
        whatsapp: '+919876543210',
        whatsappLink: 'https://wa.me/919876543210',
      },
    });
    const [other] = await squadService.listSent('p2', {}, NOW);
    expect(other).toMatchObject({ status: 'expired', contactUnlocked: false });
    expect(other.player.phone).toBeNull();
    expect((await squadService.listPicked('c1'))[0].phone).toBe('+919876543210');

    // Accepting twice is harmless; the expired one cannot be accepted.
    expect((await squadService.acceptInvite('p1', a.invite.id, NOW)).invite.status).toBe(
      'accepted',
    );
    await expect(squadService.acceptInvite('p1', b.invite.id, NOW)).rejects.toThrow(/expired/);
    expect(await squadService.browse('p2', {}, NOW)).toHaveLength(0);
  });

  it('keeps contact hidden after a rejection; the captain cannot invite again', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    const { invite } = await squadService.invite(CAPTAIN, id, {}, NOW);
    const rejected = await squadService.rejectInvite('p1', invite.id, NOW);
    expect(rejected.invite).toMatchObject({ status: 'rejected', canAccept: false });
    expect(db.listings.get(id).status).toBe('active');
    expect(db.pushes.at(-1)).toMatchObject({
      event: 'squad_invite_rejected',
      recipients: [{ uid: 'c1' }],
    });
    const [sent] = await squadService.listSent('c1', {}, NOW);
    expect(sent).toMatchObject({ status: 'rejected', contactUnlocked: false });
    expect(JSON.stringify(sent)).not.toContain('9876543210');
    await expect(squadService.acceptInvite('p1', invite.id, NOW)).rejects.toThrow(
      /already rejected/,
    );
    await expect(squadService.invite(CAPTAIN, id, {}, NOW)).rejects.toThrow(/declined/);
    expect(await squadService.listIncoming('p1', {}, NOW)).toHaveLength(0);
    expect(await squadService.listIncoming('p1', { status: 'all' }, NOW)).toHaveLength(1);
  });

  it('lets the captain cancel and re-invite; removing the listing expires pending invites', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    const { invite } = await squadService.invite(CAPTAIN, id, {}, NOW);
    await expect(squadService.cancelInvite('p2', invite.id, NOW)).rejects.toThrow(/not found/);
    expect((await squadService.cancelInvite('c1', invite.id, NOW)).invite.status).toBe('cancelled');
    expect((await squadService.invite(CAPTAIN, id, {}, NOW)).invite.status).toBe('pending');

    await squadService.remove('p1', id, NOW);
    expect(db.invites.get(invite.id)).toMatchObject({
      status: 'expired',
      closedReason: 'listing_removed',
    });
    await expect(squadService.acceptInvite('p1', invite.id, NOW)).rejects.toThrow(/expired/);
  });

  it('shows a pending invite as expired once the game window is over', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    const { invite } = await squadService.invite(CAPTAIN, id, {}, NOW);
    const after = fromIst(SAT, '22:00');
    expect((await squadService.listIncoming('p1', { status: 'all' }, after))[0].status).toBe(
      'expired',
    );
    await expect(squadService.acceptInvite('p1', invite.id, after)).rejects.toThrow(/expired/);
    await expect(squadService.invite({ uid: 'p2' }, id, {}, NOW)).resolves.toBeTruthy();
  });

  it('reports the outcome once, only by the picker, after the start; credits points for playing', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    await inviteAndAccept(id);

    await expect(squadService.reportOutcome('c1', id, { outcome: 'played' }, NOW)).rejects.toThrow(
      /once the game time has started/,
    );
    const gameTime = later('19:00');
    await expect(
      squadService.reportOutcome('p2', id, { outcome: 'played' }, gameTime),
    ).rejects.toThrow(/Only the captain/);

    const result = await squadService.reportOutcome(
      'c1',
      id,
      { outcome: 'played', rating: 4 },
      gameTime,
    );
    expect(result.pointsCredited).toBe(10);
    expect(result.listing).toMatchObject({ status: 'closed', outcome: 'played', rating: 4 });
    expect(db.credits).toEqual([{ playerId: 'p1', listingId: id }]);
    await new Promise((resolve) => setImmediate(resolve)); // the push is sent after the answer
    expect(db.pushes.at(-1)).toMatchObject({
      event: 'squad_outcome',
      recipients: [{ uid: 'p1' }],
      message: {
        title: 'Thanks for playing! +10 points',
        body: 'Captain marked you as played for Football on 2026-12-05 and rated you 4/5.',
      },
    });
    expect(db.users.get('p1').squadStats).toEqual({
      played: 1,
      noShows: 0,
      ratingSum: 4,
      ratingCount: 1,
    });

    await expect(
      squadService.reportOutcome('c1', id, { outcome: 'no_show' }, gameTime),
    ).rejects.toThrow(/already reported/);
    expect(db.credits).toHaveLength(1);
  });

  it('records a no-show without points and refuses a rating for it', async () => {
    const { id } = await squadService.create(PLAYER, body(), NOW);
    await inviteAndAccept(id);
    const gameTime = later('19:00');

    await expect(
      squadService.reportOutcome('c1', id, { outcome: 'no_show', rating: 1 }, gameTime),
    ).rejects.toThrow(/Only rate a player who played/);

    const result = await squadService.reportOutcome('c1', id, { outcome: 'no_show' }, gameTime);
    expect(result.pointsCredited).toBe(0);
    expect(db.credits).toHaveLength(0);
    expect(db.users.get('p1').squadStats).toEqual({
      played: 0,
      noShows: 1,
      ratingSum: 0,
      ratingCount: 0,
    });
  });
});
