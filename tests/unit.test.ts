import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TARGET_MODELS } from '../src/config.js';
import { RadarDatabase } from '../src/db.js';
import { classifyListing, formatMatrixMessage, isExcludedAd, normalizeText, toMatchedListing } from '../src/matching.js';
import { inspectRoom, isValidRoomId, isValidRoomAlias, isValidUserId, sendTextMessage } from '../src/matrix.js';
import { sendPendingListings, uniqueByDedupKey } from '../src/scanner.js';
import type { RawListing } from '../src/types.js';
import { parseDoozCreatedOnMs } from '../src/sources/dooz.js';
import { isFreshOpenSooqListing } from '../src/freshness.js';

function ad(overrides: Partial<RawListing> = {}): RawListing {
  return {
    source: 'opensooq',
    externalId: '123456',
    url: 'https://jo.opensooq.com/ar/search/123456',
    title: 'BYD Seal 2025 كهربائي',
    make: 'بي واي دي',
    model: 'سيل',
    year: 2025,
    priceJod: 18500,
    currency: 'JOD',
    identity: 'BYD Seal 2025 كهربائي 2025 بي واي دي سيل',
    structured: '2025 بي واي دي سيل',
    ...overrides
  };
}

test('all 25 requested models are configured exactly once', () => {
  assert.equal(TARGET_MODELS.length, 25);
  assert.equal(new Set(TARGET_MODELS.map(m => m.name)).size, 25);
  assert.equal(new Set(TARGET_MODELS.map(m => m.key)).size, 25);
});

test('exact model classification accepts exact matches', () => {
  const cases: Array<[string, string]> = [
    ['BYD Song Plus Champion 2023', 'BYD Song Plus Champion'],
    ['BYD Seal U 2027 كهربائي', 'BYD Seal U'],
    ['BYD Yuan Plus 2023', 'BYD Yuan Plus'],
    ['BYD Qin Plus 2024', 'BYD Qin Plus'],
    ['BYD Destroyer 05 2024', 'BYD Destroyer 05'],
    ['BYD Seal EV 2025', 'BYD Seal'],
    ['BYD Seagull 2024', 'BYD Seagull'],
    ['BYD Dolphin 2023', 'BYD Dolphin'],
    ['BYD Song L Excellence 2024', 'BYD Song L'],
    ['BYD HAN 2021', 'BYD Han'],
    ['Volkswagen ID.4 PRO 2021', 'Volkswagen ID.4'],
    ['VW ID6 X PRO 2021', 'Volkswagen ID.6'],
    ['مرسيدس C180 موديل 2012', 'Mercedes-Benz C-Class'],
    ['Mercedes E200 2021', 'Mercedes-Benz E-Class'],
    ['Jetour T2 plug in hybrid 2025', 'Jetour T2 Hybrid'],
    ['BMW i3 eDrive35L 2023', 'BMW i3'],
    ['BMW i4 eDrive35 2024', 'BMW i4'],
    ['BMW 530e 2022', 'BMW 530e'],
    ['Toyota bZ3 2023', 'Toyota bZ3'],
    ['Toyota bZ4X 2023', 'Toyota bZ4'],
    ['تويوتا هايلاندر 2023 هايبرد', 'Toyota Highlander'],
    ['Toyota RAV4 2022', 'Toyota RAV4'],
    ['تويوتا كورولا 2022 هايبرد', 'Toyota Corolla'],
    ['Toyota Camry HEV 2026', 'Toyota Camry'],
    ['تويوتا CHR موديل 2022', 'Toyota C-HR']
  ];
  for (const [title, expected] of cases) {
    const result = classifyListing(ad({ title, identity: title, make: '', model: '', structured: '' }));
    assert.equal(result?.name, expected, `expected "${title}" -> "${expected}"`);
  }
});

test('strict rejection of similar but unrequested models', () => {
  const rejects: Array<[string, string | null]> = [
    ['Toyota Corolla Cross 2024', null],
    ['BYD Seal U 2027', 'BYD Seal U'],
    ['Byd seel -06-DMI 2025 بي واي دي سييل 06', null],
    ['سيل 5 2027 عداد زيرو', null],
    ['BYD SEAL DM-i Plug-in Hybrid 2025', null],
    ['BYD Song L DM-i 2025', null],
    ['BYD Yuan Up 2025', null],
    ['BYD Qin L DM-i 2025', null],
    ['BYD Dolphin Surf 2026', null],
    ['Toyota Grand Highlander 2024', null],
    ['Jetour T2 2025 بنزين', null],
    ['Mercedes GLC 300 2022', null],
    ['Mercedes C43 AMG 2023', null],
    ['BMW 530i 2022', null],
    ['BMW i3 REX 2018', null]
  ];
  for (const [title, expected] of rejects) {
    const result = classifyListing(ad({ title, identity: title, make: '', model: '', structured: '' }));
    assert.equal(result?.name ?? null, expected, `should reject "${title}" for ${expected ?? 'all models'}`);
  }
});

test('rejects mismatched brand chips and excluded non-car ads', () => {
  assert.equal(
    classifyListing(
      ad({
        title: 'كيا سورينتو 2021 فحص كامل',
        make: 'تويوتا',
        model: 'C-HR',
        identity: 'كيا سورينتو 2021 تويوتا C-HR GX',
        structured: '2023 تويوتا C-HR GX'
      })
    ),
    null
  );
  assert.equal(isExcludedAd('للإيجار BYD Seal 2025'), true);
  assert.equal(isExcludedAd('كمبيوتر شرق اوسط T2 وأوامر صوتيه جيتور'), true);
  assert.equal(isExcludedAd('قطع غيار BYD Seal'), true);
  assert.equal(isExcludedAd('سكراب تويوتا كامري'), true);
});

test('enforces Jordan year and JOD price bounds', () => {
  assert.equal(classifyListing(ad({ year: 1979 })), null);
  assert.equal(classifyListing(ad({ year: 2028 })), null);
  assert.equal(classifyListing(ad({ priceJod: 100001 })), null);
  assert.equal(classifyListing(ad({ priceJod: null })), null);
  assert.ok(classifyListing(ad({ year: 1980, priceJod: 0 })));
  assert.ok(classifyListing(ad({ year: 2027, priceJod: 100000 })));
});

test('Matrix message has the exact requested format with no images', () => {
  const model = TARGET_MODELS[0]!;
  const listing = ad({
    title: 'BYD Song Plus Champion 2023',
    identity: 'BYD Song Plus Champion 2023',
    year: 2024,
    priceJod: 18500,
    source: 'opensooq',
    url: 'https://jo.opensooq.com/ar/search/999'
  });
  const text = formatMatrixMessage(toMatchedListing(listing, model));
  assert.equal(
    text,
    [
      'إعلان جديد 🚗',
      '',
      'السيارة: BYD Song Plus Champion',
      'السعر: 18,500 دينار',
      'السنة: 2024',
      'المصدر: OpenSooq',
      '',
      'رابط الإعلان: https://jo.opensooq.com/ar/search/999'
    ].join('\n')
  );
  assert.equal(/https?:\/\/\S+\.(jpg|png|webp)/i.test(text), false);
});

test('Matrix IDs validate correctly', () => {
  assert.equal(isValidRoomId('!nja5b3x_ppQLWC9wYCi7lgvUFx6_EB80WsuvDnNr6Tc'), true);
  assert.equal(isValidRoomId('!abcdefghij:matrix.org'), true);
  assert.equal(isValidRoomId('not-a-room'), false);
  assert.equal(isValidRoomAlias('#car-radar-jordan:matrix.org'), true);
  assert.equal(isValidUserId('@naser.toha:matrix.org'), true);
  assert.equal(isValidUserId('naser.toha'), false);
  assert.equal(normalizeText('بِسْمِ الله ٢٠٢٤'), 'بسم الله 2024');
});

test('SQLite stores ads once and tracks unsent retries and scan runs', () => {
  const db = new RadarDatabase(':memory:');
  const model = TARGET_MODELS[5]!;
  const listing = toMatchedListing(ad({ externalId: '111', url: 'https://jo.opensooq.com/ar/search/111' }), model);
  assert.equal(db.insertListing(listing), true);
  assert.equal(db.insertListing(listing), false);
  assert.equal(db.isKnown(listing), true);
  assert.equal(db.getUnsent().length, 1);
  db.markSent(listing.dedupKey, '$event123');
  assert.equal(db.getUnsent().length, 0);
  const stats = db.getStats();
  assert.equal(stats.total, 1);
  assert.equal(stats.sent, 1);
  assert.equal(stats.bySource.opensooq, 1);
  db.recordScanRun(
    { startedAt: '2026-01-01', finishedAt: '2026-01-01', rawFetched: 1, matched: 1, newAds: 1, sent: 1, sendFailures: 0, sourceFailures: 0 },
    {}
  );
  assert.equal(db.getRecentRuns(1).length, 1);

  // Baseline ads stay in dedup history but must never be retried/sent as "new".
  const baseline = toMatchedListing(
    ad({ externalId: '222', url: 'https://jo.opensooq.com/ar/search/222', title: 'BYD Seal 2024', priceJod: 21000, year: 2024, identity: 'BYD Seal 2024' }),
    model
  );
  assert.equal(db.insertListing(baseline, false), true);
  assert.equal(db.insertListing(baseline, false), false);
  assert.equal(db.getUnsent().some(r => r.dedup_key === baseline.dedupKey), false);
  db.close();
});

test('Matrix joined_members response uses the spec `joined` field', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    calls.push(String(input));
    return new Response(
      JSON.stringify({ joined: { '@naser.toha:matrix.org': { display_name: 'TOHA CARS' } } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;
  try {
    const room = await inspectRoom({
      homeserver: 'https://matrix.org',
      botToken: 'TEST_TOKEN_NOT_REAL',
      roomId: '!nja5b3x_ppQLWC9wYCi7lgvUFx6_EB80WsuvDnNr6Tc',
      recipient: '@naser.toha:matrix.org',
      scanIntervalMinutes: 15,
      dbPath: ':memory:',
      opensooqMaxPages: 2,
      doozMaxPages: 2,
      requestTimeoutMs: 5000,
      sendTestMessage: false,
      sendBaseline: false
    });
    assert.equal(room.joined, true);
    assert.equal(room.memberCount, 1);
    assert.equal(room.recipientInRoom, true);
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('delivery candidates are deduplicated by dedupKey', () => {
  const list = [
    { dedupKey: 'opensooq:1' },
    { dedupKey: 'opensooq:1' },
    { dedupKey: 'dooz:2' }
  ];
  assert.deepEqual(uniqueByDedupKey(list), [{ dedupKey: 'opensooq:1' }, { dedupKey: 'dooz:2' }]);
});

test('sendPendingListings sends only saved pending ads, keeps failures pending, and never repeats sent ads', async () => {
  const prevInterval = process.env.MATRIX_SEND_INTERVAL_MS;
  process.env.MATRIX_SEND_INTERVAL_MS = '0';
  const db = new RadarDatabase(':memory:');
  const model = TARGET_MODELS[5]!;
  const first = toMatchedListing(ad({ externalId: 'p1', url: 'https://jo.opensooq.com/ar/search/p1', priceJod: 18100 }), model);
  const second = toMatchedListing(ad({ externalId: 'p2', url: 'https://jo.opensooq.com/ar/search/p2', priceJod: 18200 }), model);
  const baseline = toMatchedListing(ad({ externalId: 'b1', url: 'https://jo.opensooq.com/ar/search/b1', priceJod: 18300 }), model);
  const alreadySent = toMatchedListing(ad({ externalId: 's1', url: 'https://jo.opensooq.com/ar/search/s1', priceJod: 18400 }), model);
  assert.equal(db.insertListing(first), true);
  assert.equal(db.insertListing(second), true);
  assert.equal(db.insertListing(baseline, false), true);
  assert.equal(db.insertListing(alreadySent), true);
  db.markSent(alreadySent.dedupKey, '$previous');

  const config = {
    homeserver: 'https://matrix.org',
    botToken: 'TEST_TOKEN_NOT_REAL',
    roomId: '!nja5b3x_ppQLWC9wYCi7lgvUFx6_EB80WsuvDnNr6Tc',
    recipient: '@naser.toha:matrix.org',
    scanIntervalMinutes: 15,
    dbPath: ':memory:',
    opensooqMaxPages: 2,
    doozMaxPages: 2,
    requestTimeoutMs: 5000,
    sendTestMessage: false,
    sendBaseline: false
  };

  const bodies: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    if (!url.includes('/send/m.room.message/')) throw new Error('unexpected Matrix call: ' + url);
    const body = String((init?.body as string) ?? '');
    bodies.push(body);
    if (body.includes('https://jo.opensooq.com/ar/search/p2')) {
      return new Response(JSON.stringify({ errcode: 'M_UNKNOWN', error: 'temporary failure' }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ event_id: '$ok-first' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  try {
    const firstRun = await sendPendingListings(config, db);
    assert.equal(firstRun.attempted, 2);
    assert.equal(firstRun.sent, 1);
    assert.equal(firstRun.failures.length, 1);
    assert.equal(firstRun.remaining, 1);
    assert.equal(bodies.filter(b => b.includes('search/p1')).length, 1);
    assert.ok(bodies.some(b => b.includes('search/p2')));
    assert.equal(bodies.some(b => b.includes('search/b1') || b.includes('search/s1')), false);
    assert.equal(db.getStats().sent, 2); // p1 + alreadySent
    assert.equal(db.getStats().pending, 1); // p2 stays pending
    assert.ok(db.getUnsent().some(r => r.dedup_key === second.dedupKey));

    // Retry: only the failed ad is attempted; previously sent ads are never repeated.
    bodies.length = 0;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      bodies.push(String((init?.body as string) ?? ''));
      return new Response(JSON.stringify({ event_id: '$ok-retry' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const retry = await sendPendingListings(config, db);
    assert.equal(retry.attempted, 1);
    assert.equal(retry.sent, 1);
    assert.equal(retry.remaining, 0);
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0]!.includes('https://jo.opensooq.com/ar/search/p2'));
    assert.equal(db.getStats().sent, 3);
    assert.equal(db.getStats().pending, 0);
    assert.equal(db.getUnsent().some(r => r.dedup_key === baseline.dedupKey), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (prevInterval === undefined) delete process.env.MATRIX_SEND_INTERVAL_MS;
    else process.env.MATRIX_SEND_INTERVAL_MS = prevInterval;
    db.close();
  }
});

test('sendTextMessage honors M_LIMIT_EXCEEDED retry_after_ms with the same transaction ID', async () => {
  const prevInterval = process.env.MATRIX_SEND_INTERVAL_MS;
  process.env.MATRIX_SEND_INTERVAL_MS = '0';
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  const config = {
    homeserver: 'https://matrix.org',
    botToken: 'TEST_TOKEN_NOT_REAL',
    roomId: '!nja5b3x_ppQLWC9wYCi7lgvUFx6_EB80WsuvDnNr6Tc',
    recipient: '@naser.toha:matrix.org',
    scanIntervalMinutes: 15,
    dbPath: ':memory:',
    opensooqMaxPages: 2,
    doozMaxPages: 2,
    requestTimeoutMs: 5000,
    sendTestMessage: false,
    sendBaseline: false
  };
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    urls.push(String(input));
    if (urls.length === 1) {
      return new Response(JSON.stringify({ errcode: 'M_LIMIT_EXCEEDED', error: 'Too Many Requests', retry_after_ms: 10 }), {
        status: 429, headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ event_id: '$ok-after-429' }), {
      status: 200, headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;
  try {
    const res = await sendTextMessage(config, 'test body');
    assert.equal(res.ok, true);
    assert.equal(res.eventId, '$ok-after-429');
    assert.equal(urls.length, 2);
    assert.equal(urls[0], urls[1]); // same txnId => idempotent retry
  } finally {
    globalThis.fetch = originalFetch;
    if (prevInterval === undefined) delete process.env.MATRIX_SEND_INTERVAL_MS;
    else process.env.MATRIX_SEND_INTERVAL_MS = prevInterval;
  }
});

import { parseDoozCreatedOnMs } from '../src/sources/dooz.js';
import { isFreshOpenSooqListing } from '../src/freshness.js';

test('isKnown does not treat different URL/externalId as duplicate just because fingerprint matches', () => {
  const db = new RadarDatabase(':memory:');
  const model = TARGET_MODELS[5]!;
  const a = toMatchedListing(ad({ externalId: '111', url: 'https://jo.opensooq.com/ar/search/111', title: 'BYD Seal 2025', year: 2025, priceJod: 20000, identity: 'BYD Seal 2025' }), model);
  const b = toMatchedListing(ad({ externalId: '222', url: 'https://jo.opensooq.com/ar/search/222', title: 'BYD Seal 2025', year: 2025, priceJod: 20000, identity: 'BYD Seal 2025' }), model);
  // fingerprints match by design but they are different ads (different id/url)
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.dedupKey, b.dedupKey);
  assert.equal(db.insertListing(a), true);
  assert.equal(db.insertListing(b), true);
  assert.equal(db.getStats().total, 2);
  db.close();
});

test('bot_state stores and updates values', () => {
  const db = new RadarDatabase(':memory:');
  assert.equal(db.getState('missing'), undefined);
  db.setState('k', 'v1');
  assert.equal(db.getState('k'), 'v1');
  db.setState('k', 'v2');
  assert.equal(db.getState('k'), 'v2');
  db.close();
});

test('parseDoozCreatedOnMs parses Amman local timestamp', () => {
  const ms = parseDoozCreatedOnMs('2026-12-27T14:34:51.07');
  assert.equal(typeof ms, 'number');
  // 14:34:51 Amman (+03:00) => 11:34:51 UTC
  assert.equal(new Date(ms!).toISOString().startsWith('2026-12-27T11:34:51'), true);
  assert.equal(parseDoozCreatedOnMs('bad'), null);
});

test('OpenSooq self freshness uses relative time text', () => {
  const fresh = isFreshOpenSooqListing({ ...ad({ source: 'opensooq', externalId: '999' }), timeText: 'قبل ساعتين' } as any, [], Date.now(), 24);
  const old = isFreshOpenSooqListing({ ...ad({ source: 'opensooq', externalId: '999' }), timeText: 'قبل 3 أشهر' } as any, [], Date.now(), 24);
  assert.equal(fresh, true);
  assert.equal(old, false);
});
