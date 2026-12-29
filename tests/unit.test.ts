import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { TARGET_MODELS, type AppConfig } from '../src/config.js';
import { RadarDatabase, type ListingRow } from '../src/db.js';
import { classifyListing, formatMatrixMessage, isExcludedAd, normalizeText, toMatchedListing } from '../src/matching.js';
import { inspectRoom, isValidRoomId, isValidRoomAlias, isValidUserId, seedBotStateTokens, sendTextMessage, verifyEventInRoom } from '../src/matrix.js';
import { runScan, sendPendingListings, uniqueByDedupKey } from '../src/scanner.js';
import { ScanScheduler } from '../src/scheduler.js';
import type { RawListing, TargetModel } from '../src/types.js';
import { parseAds, parseDoozCreatedOnMs, fetchDoozModel, type DoozAd } from '../src/sources/dooz.js';
import { parseHtmlCards, fetchOpenSooqModel, isValidOpenSooqHtml as osIsValidHtml, extractRawCardIds as osExtractRawIds } from '../src/sources/opensooq.js';
import { isFreshOpenSooqListing } from '../src/freshness.js';
import { rowToWebsiteItem, pushItemsToWebsite, type WebsiteIngestItem } from '../src/website.js';

function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    homeserver: 'https://matrix.org',
    botToken: 'TEST_TOKEN_NOT_REAL',
    roomId: '!nja5b3x_ppQLWC9wYCi7lgvUFx6_EB80WsuvDnNr6Tc',
    recipient: '@naser.toha:matrix.org',
    scanIntervalMinutes: 15,
    dbPath: ':memory:',
    opensooqMaxPages: 1,
    doozMaxPages: 1,
    requestTimeoutMs: 5000,
    sendTestMessage: false,
    sendBaseline: false,
    ...overrides
  };
}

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

test('all 26 requested models are configured exactly once', () => {
  assert.equal(TARGET_MODELS.length, 26);
  assert.equal(new Set(TARGET_MODELS.map(m => m.name)).size, 26);
  assert.equal(new Set(TARGET_MODELS.map(m => m.key)).size, 26);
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
    ['Jetour T2 2025', 'Jetour T2'],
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
    ['Jetour T2 2025 ?????', 'Jetour T2'],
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
  assert.ok(classifyListing(ad({ year: 2015, priceJod: 0 })));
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

// ---------------------------------------------------------------------------
// Parser rules: year=0, price=0, raw-year rejection, DD-MM-YYYY time extraction
// ---------------------------------------------------------------------------

function osCardHtml(opts: { id: string; title: string; yearChip?: string; priceText?: string; timeText?: string; modelChip?: string; makeChip?: string }): string {
  const chip = opts.yearChip !== undefined
    ? `<img src="https://cdn.opensooq.com/icons/star_cps/year.webp" alt="السنة"/>${opts.yearChip}`
    : '';
  const modelChip = opts.modelChip ?? 'كامري';
  const makeChip = opts.makeChip ?? 'تويوتا';
  return `<a class="postListItemData something" data-id1="${opts.id}" href="/ar/search/${opts.id}" data-city="Amman">
    <div class="price"><span class="text-[#c62828] font-bold">${opts.priceText ?? '18,500 دينار'}</span></div>
    <h2 class="title">${opts.title}</h2>
    ${chip}
    <img src="https://cdn.opensooq.com/icons/star_cps/make_mode_trim.webp" alt="الماركة"/>${makeChip}
    <img src="https://cdn.opensooq.com/icons/star_cps/make_mode_trim.webp" alt="الموديل"/>${modelChip}
    <span class="col-span-2 text-xs">${opts.timeText ?? 'قبل 5 دقائق'}</span>
  </a>`;
}

function osPage(cardsHtml: string[]): string {
  const inner = cardsHtml.length ? cardsHtml.join('\n') : 'لا توجد إعلانات مطابقة';
  const shell = '<div class="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 py-6" data-serp-layout="cars-for-sale-jordan">' + 'x'.repeat(240) + '</div>';
  return `<!DOCTYPE html><html lang="ar"><head><title>سيارات للبيع في الأردن | السوق المفتوح</title></head><body><div id="__next"><main id="serp-results" class="serp-results">${shell}${inner}</main></div></body></html>`;
}

test('OpenSooq parser: allows year=0 and price=0, rejects raw 1979/2010/2028, extracts DD-MM-YYYY timeText', () => {
  const html = osPage([
    osCardHtml({ id: '900001', title: 'تويوتا كامري فل كامل', priceText: '0 دينار', timeText: 'قبل ساعتين' }), // no year chip / year in title => 0
    osCardHtml({ id: '900002', title: 'تويوتا كامري 2015', yearChip: '2015', priceText: '12,000 دينار', timeText: '27-12-2026' }),
    osCardHtml({ id: '900003', title: 'تويوتا كامري 1979', yearChip: '1979' }),
    osCardHtml({ id: '900004', title: 'تويوتا كامري 2010', yearChip: '2010' }),
    osCardHtml({ id: '900005', title: 'تويوتا كامري 2028', yearChip: '2028' }),
    osCardHtml({ id: '900006', title: 'تويوتا كامري بدون سنة', yearChip: 'غير محدد', timeText: 'أمس' }),
    osCardHtml({ id: '900007', title: 'تويوتا كامري سعر دولار', priceText: '$ 18000' })
  ]);
  const parsed = parseHtmlCards(html);
  const ids = parsed.map(p => p.externalId);
  assert.deepEqual(ids.sort(), ['900001', '900002', '900006'].sort());
  const p1 = parsed.find(p => p.externalId === '900001')!;
  assert.equal(p1.year, 0);
  assert.equal(p1.priceJod, 0);
  assert.ok(classifyListing(p1), 'year=0 price=0 known-model listing must pass classifyListing');
  const p2 = parsed.find(p => p.externalId === '900002')!;
  assert.equal(p2.timeText, '27-12-2026');
  assert.equal(p2.year, 2015);
  assert.equal(p2.city, 'عمان');
});

test('Dooz parser: year=0, price=0 JD, sourceSlug preference, raw year/currency/hidden rejection', () => {
  const ads: DoozAd[] = [
    { PostID: 101, VehicleFullName: 'Toyota Camry', CarMake: 'Toyota', CarModel: 'Camry', ModelYearCode: 0, Price: 0, Currency: 'JD', PostSlug: 'en-slug-1', PostSlugAr: 'ar-slug-1' },
    { PostID: 102, VehicleFullName: 'Toyota Camry 1979', CarMake: 'Toyota', CarModel: 'Camry', ModelYearCode: 1979, Price: 9000, Currency: 'JD' },
    { PostID: 103, VehicleFullName: 'Toyota Camry 2010', CarMake: 'Toyota', CarModel: 'Camry', ModelYearCode: 2010, Price: 9000, Currency: 'JD' },
    { PostID: 104, VehicleFullName: 'Toyota Camry 2028', CarMake: 'Toyota', CarModel: 'Camry', ModelYearCode: 2028, Price: 9000, Currency: 'JD' },
    { PostID: 105, VehicleFullName: 'Toyota Camry USD', CarMake: 'Toyota', CarModel: 'Camry', ModelYearCode: 2022, Price: 18000, Currency: 'USD' },
    { PostID: 106, VehicleFullName: 'Toyota Camry hidden', CarMake: 'Toyota', CarModel: 'Camry', ModelYearCode: 2022, Price: 18000, Currency: 'JD', IsPriceHidden: true }
  ];
  const parsed = parseAds(ads);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.year, 0);
  assert.equal(parsed[0]!.priceJod, 0);
  assert.equal(parsed[0]!.sourceSlug, 'en-slug-1'); // GetPublicPost needs canonical PostSlug
  assert.ok(parsed[0]!.url.includes(encodeURIComponent('ar-slug-1').slice(0, 5)) || parsed[0]!.url.includes(encodeURI('ar-slug-1')));
  assert.ok(classifyListing(parsed[0]!), 'Dooz year=0 price=0 Camry should classify');
  assert.equal(classifyListing({ ...parsed[0]!, year: 0, priceJod: 0 }), TARGET_MODELS.find(m => m.key === 'toyota-camry'));
});

// ---------------------------------------------------------------------------
// Pagination: never stop on filtered/seen parsed items; stop on empty/no-new raw
// ---------------------------------------------------------------------------

const singleQueryModel: TargetModel = {
  ...TARGET_MODELS.find(m => m.key === 'toyota-camry')!,
  openSooqQuery: 'ZZUnitTestCamry',
  openSooqQueries: ['ZZUnitTestCamry']
};

test('OpenSooq pagination: 1 seen / filtered items do not stop; stops on empty raw page; uses ?query= not sort_code=recent', async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('page=2')) {
      return new Response(osPage([
        osCardHtml({ id: '200001', title: 'تويوتا كامري 2025', yearChip: '2025' }), // already seen raw ID
        osCardHtml({ id: '200004', title: 'تويوتا كامري 2024', yearChip: '2024' })
      ]), { status: 200 });
    }
    if (url.includes('page=3')) {
      return new Response(osPage([]), { status: 200 });
    }
    return new Response(osPage([
      osCardHtml({ id: '200001', title: 'تويوتا كامري 2025', yearChip: '2025' }),
      osCardHtml({ id: '200002', title: 'كيا سبورتاج 2020', yearChip: '2020', modelChip: 'سبورتاج', makeChip: 'كيا' }),
      osCardHtml({ id: '200003', title: 'تويوتا كامري 2010', yearChip: '2010' })
    ]), { status: 200 });
  }) as typeof fetch;
  try {
    const res = await fetchOpenSooqModel(singleQueryModel, 5, 5000);
    assert.equal(res.success, true);
    assert.equal(urls.length, 3);
    assert.ok(urls[0]!.includes('?query=ZZUnitTestCamry'));
    assert.ok(!urls.some(u => u.includes('sort_code=recent')));
    assert.ok(urls[1]!.includes('page=2') && urls[2]!.includes('page=3'));
    // Parser returns year/price-valid cards (incl. Sportage; 2010 filtered in parser); model identity is classifyListing's job.
    assert.deepEqual(res.listings.map(l => l.externalId).sort(), ['200001', '200002', '200004']);
    const camrys = res.listings.map(l => classifyListing(l)).filter(Boolean);
    assert.deepEqual(camrys.map(m => m!.key).sort(), ['toyota-camry', 'toyota-camry']);
    assert.equal(res.httpPagesOk, 3);
    assert.equal(res.rawCards, 4); // 200001, 200002, 200003, 200004 raw IDs
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenSooq pagination: stops on page with no NEW raw IDs; filtered-out NEW raw cards never stop early', async () => {
  const originalFetch = globalThis.fetch;
  // Part A: all-duplicate raw page stops
  let urls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('page=2')) {
      return new Response(osPage([
        osCardHtml({ id: '300001', title: 'تويوتا كامري 2024', yearChip: '2024' }),
        osCardHtml({ id: '300002', title: 'تويوتا كامري 2023', yearChip: '2023' })
      ]), { status: 200 });
    }
    return new Response(osPage([
      osCardHtml({ id: '300001', title: 'تويوتا كامري 2024', yearChip: '2024' }),
      osCardHtml({ id: '300002', title: 'تويوتا كامري 2023', yearChip: '2023' })
    ]), { status: 200 });
  }) as typeof fetch;
  try {
    const res = await fetchOpenSooqModel(singleQueryModel, 5, 5000);
    assert.equal(urls.length, 2);
    assert.equal(urls.some(u => u.includes('page=3')), false);
    assert.equal(res.httpPagesOk, 2);
    assert.equal(res.rawCards, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Part B: page 1 has ZERO parser-valid listings (all raw years out of range) but 2 NEW raw cards => must fetch page 2
  urls = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    urls.push(url);
    if (url.includes('page=2')) {
      return new Response(osPage([osCardHtml({ id: '400003', title: 'تويوتا كامري 2025', yearChip: '2025' })]), { status: 200 });
    }
    if (url.includes('page=3')) return new Response(osPage([]), { status: 200 });
    return new Response(osPage([
      osCardHtml({ id: '400001', title: 'كيا سبورتاج 2010', yearChip: '2010', modelChip: 'سبورتاج', makeChip: 'كيا' }),
      osCardHtml({ id: '400002', title: 'نيسان صني 2012', yearChip: '2012', modelChip: 'صني', makeChip: 'نيسان' })
    ]), { status: 200 });
  }) as typeof fetch;
  try {
    const res = await fetchOpenSooqModel(singleQueryModel, 5, 5000);
    assert.equal(urls.length, 3);
    assert.deepEqual(res.listings.map(l => l.externalId), ['400003']);
    assert.equal(res.rawCards, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenSooq malformed HTTP-200 and HTTP-202 challenge rejected honestly; legit empty search page is healthy', async () => {
  const originalFetch = globalThis.fetch;
  try {
    // Malformed HTTP 200 (no cards, no serp markers, challenge/empty error page)
    globalThis.fetch = (async () =>
      new Response('<html><head><title>Error</title></head><body>' + 'x'.repeat(300) + '</body></html>', { status: 200 })) as typeof fetch;
    const bad200 = await fetchOpenSooqModel(singleQueryModel, 3, 3000);
    assert.equal(bad200.success, false);
    assert.equal(bad200.httpPagesOk, 0);

    // HTTP 202 challenge — never retried, marks source blocked/failed
    let calls202 = 0;
    globalThis.fetch = (async () => {
      calls202++;
      return new Response('<html><head><title>Just a moment...</title></head><body>challenge-platform</body></html>', { status: 202 });
    }) as typeof fetch;
    const r202 = await fetchOpenSooqModel(singleQueryModel, 3, 3000);
    assert.equal(r202.success, false);
    assert.equal(r202.statusCode, 202);
    assert.equal(calls202, 1);

    // Legit empty results page HTTP 200 with Arabic empty state => valid page, 0 listings
    globalThis.fetch = (async () => new Response(osPage([]), { status: 200 })) as typeof fetch;
    const emptyOk = await fetchOpenSooqModel(singleQueryModel, 3, 3000);
    assert.equal(emptyOk.success, true);
    assert.equal(emptyOk.httpPagesOk, 1);
    assert.equal(emptyOk.listings.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function doozAdObj(id: number, year: number | undefined): DoozAd {
  return {
    PostID: id,
    PostSlug: `camry-${id}`,
    PostSlugAr: `camry-${id}`,
    VehicleFullName: `Toyota Camry ${year ?? ''}`,
    CarMake: 'Toyota',
    CarModel: 'Camry',
    ModelYearCode: year,
    Price: 19000,
    Currency: 'JD'
  };
}

test('Dooz pagination stops on empty/no-new raw IDs, filters raw years only in parser, rejects malformed 200 & 202', async () => {
  const originalFetch = globalThis.fetch;
  const pagesRequested: number[] = [];
  const bodiesSeen: any[] = [];
  try {
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodiesSeen.push(body);
      const p = Number(body.PageNO);
      pagesRequested.push(p);
      if (p === 1) return new Response(JSON.stringify({ ads: [doozAdObj(101, 2010), doozAdObj(102, 2024)], AdsCount: 3 }), { status: 200 });
      if (p === 2) return new Response(JSON.stringify({ ads: [doozAdObj(102, 2024), doozAdObj(103, 0)], AdsCount: 3 }), { status: 200 });
      return new Response(JSON.stringify({ ads: [doozAdObj(103, 0)], AdsCount: 999 }), { status: 200 }); // page 3: all raw IDs already seen (AdsCount 999 must NOT prevent no-new-raw-ID stop)
    }) as typeof fetch;
    const model = TARGET_MODELS.find(m => m.key === 'toyota-camry')!;
    const res = await fetchDoozModel(model, 6, 3000);
    assert.deepEqual(pagesRequested, [1, 2, 3]);
    assert.ok(bodiesSeen.every(b => b.MinYear === 0 && b.SortBy === 'Date: Newest'));
    assert.equal(res.success, true);
    assert.deepEqual(res.listings.map(l => l.externalId).sort(), ['102', '103']);
    assert.equal(res.listings.find(l => l.externalId === '103')!.year, 0);
    assert.equal(res.rawCards, 3);

    // Malformed HTTP 200 (missing ads array) => not a success
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'upstream schema changed' }), { status: 200 })) as typeof fetch;
    const bad = await fetchDoozModel(model, 3, 3000);
    assert.equal(bad.success, false);
    assert.equal(bad.httpPagesOk, 0);

    // HTTP 202 challenge => failure with status 202, single call
    let c202 = 0;
    globalThis.fetch = (async () => { c202++; return new Response('{}', { status: 202 }); }) as typeof fetch;
    const r202 = await fetchDoozModel(model, 3, 3000);
    assert.equal(r202.success, false);
    assert.equal(r202.statusCode, 202);
    assert.equal(c202, 1);

    // Partial pagination failure: page 1 OK, page 2 HTTP 400 -> success=true, httpPagesOk=1, partialErrors populated
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const p = Number(JSON.parse(String(init?.body || '{}')).PageNO);
      if (p === 1) return new Response(JSON.stringify({ ads: [doozAdObj(201, 2024)], AdsCount: 40 }), { status: 200 });
      return new Response('bad request', { status: 400 });
    }) as typeof fetch;
    const partial = await fetchDoozModel(model, 3, 3000);
    assert.equal(partial.success, true);
    assert.equal(partial.httpPagesOk, 1);
    assert.ok(partial.partialErrors && partial.partialErrors.length === 1, 'partial page failure must surface in partialErrors');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('real captured OpenSooq HTML fixture parses cleanly and passes validity checks', () => {
  const candidates = [
    join(process.cwd(), 'repair-backup', 'opensooq-live.html'),
    'C:\\Users\\kayan\\OneDrive\\Desktop\\ممنوع الحذف\\car-radar-jordan\\repair-backup\\opensooq-live.html'
  ];
  const found = candidates.find(p => existsSync(p));
  assert.ok(found, 'opensooq-live.html fixture must exist');
  const html = readFileSync(found!, 'utf8');
  assert.equal(osIsValidHtml(html), true);
  const rawIds = osExtractRawIds(html);
  assert.ok(rawIds.length >= 20);
  const parsed = parseHtmlCards(html);
  assert.ok(parsed.length > 0 && parsed.length <= rawIds.length);
  assert.ok(parsed.every(p => p.priceJod !== null && p.priceJod >= 0 && (p.year === 0 || (p.year >= 2015 && p.year <= 2027))));
});

// ---------------------------------------------------------------------------
// Freshness: bump vs frontier and sub-day relative text
// ---------------------------------------------------------------------------

test('OpenSooq freshness: rejects أمس/date/قبل يوم/old bumps even with recent bump timeText; accepts frontier-near fresh ads', () => {
  const now = Date.now();
  const frontier = 292086322;
  for (const timeText of ['أمس', 'امس', '27-12-2026', 'قبل يوم', 'قبل يومين']) {
    const l = { ...ad({ source: 'opensooq', externalId: String(frontier - 10) }), timeText };
    assert.equal(isFreshOpenSooqListing(l, [], now, 24, frontier), false, `should reject ${timeText}`);
  }
  const oldBump = { ...ad({ source: 'opensooq', externalId: '292022202' }), timeText: 'قبل 29 دقيقة', listingVas: 'reposted' };
  assert.equal(isFreshOpenSooqListing(oldBump, [], now, 24, frontier), false, '64k IDs behind frontier must be rejected');

  const freshAd = { ...ad({ source: 'opensooq', externalId: '292085584' }), timeText: 'قبل 18 دقيقة' };
  assert.equal(isFreshOpenSooqListing(freshAd, [], now, 24, frontier), true);

  const twoHours = { ...ad({ source: 'opensooq', externalId: '999' }), timeText: 'قبل ساعتين' };
  assert.equal(isFreshOpenSooqListing(twoHours, [], now, 24), true);
});

// ---------------------------------------------------------------------------
// Source health, transaction IDs, markSent, sendTextMessage, backoff, auth halt
// ---------------------------------------------------------------------------

test('recordSourceResult increments consecutive_failures 1->2->3 then resets to 0 with honest last_status_code', () => {
  const db = new RadarDatabase(':memory:');
  try {
    db.recordSourceResult('opensooq', false, 0, 403, 'Forbidden');
    db.recordSourceResult('opensooq', false, 0, 403, 'Forbidden');
    db.recordSourceResult('opensooq', false, 0, 202, 'Challenge');
    let os = db.getSourceHealth().find(r => r.source === 'opensooq')!;
    assert.equal(os.consecutive_failures, 3);
    assert.equal(os.last_status_code, 202);

    // Independent fault isolation: Dooz healthy while OpenSooq failing.
    db.recordSourceResult('dooz', true, 50, 200);
    os = db.getSourceHealth().find(r => r.source === 'opensooq')!;
    const dz = db.getSourceHealth().find(r => r.source === 'dooz')!;
    assert.equal(os.consecutive_failures, 3);
    assert.equal(dz.consecutive_failures, 0);

    db.recordSourceResult('opensooq', true, 120, 200);
    os = db.getSourceHealth().find(r => r.source === 'opensooq')!;
    assert.equal(os.consecutive_failures, 0);
    assert.equal(os.last_status_code, 200);
    assert.equal(os.last_error, null);
    assert.equal(os.last_listings_count, 120);
    assert.ok(os.last_success_at);
  } finally {
    db.close();
  }
});

test('send_txn_id is stable across reopen and deterministic for same dedup_key; markSent validates and preserves first sent_at/event_id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crj-txn-'));
  try {
    const file1 = join(dir, 'a.sqlite');
    const file2 = join(dir, 'b.sqlite');
    const model = TARGET_MODELS[5]!;
    const l = toMatchedListing(ad({ externalId: 'tx1', url: 'https://jo.opensooq.com/ar/search/tx1' }), model);
    const db1 = new RadarDatabase(file1);
    db1.insertListing(l);
    const t1 = db1.ensureSendTxnId(l.dedupKey);
    assert.equal(db1.ensureSendTxnId(l.dedupKey), t1);
    assert.throws(() => db1.markSent(l.dedupKey, ''));
    assert.throws(() => db1.markSent(l.dedupKey, '   '));
    db1.close();

    const db1b = new RadarDatabase(file1);
    assert.equal(db1b.ensureSendTxnId(l.dedupKey), t1, 'survives DB close/reopen');
    db1b.close();

    const db2 = new RadarDatabase(file2);
    db2.insertListing(l);
    assert.equal(db2.ensureSendTxnId(l.dedupKey), t1, 'deterministic txnId deduplicates crash-recovery retry on Matrix');
    db2.markSent(l.dedupKey, '$first-event');
    const before = (db2.db as any).prepare('SELECT sent_at, event_id FROM listings WHERE dedup_key = ?').get(l.dedupKey) as any;
    db2.markSent(l.dedupKey, '$second-event');
    const after = (db2.db as any).prepare('SELECT sent_at, event_id FROM listings WHERE dedup_key = ?').get(l.dedupKey) as any;
    assert.equal(after.sent_at, before.sent_at);
    assert.equal(after.event_id, '$first-event');
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sendTextMessage never reports ok=true on HTTP 200 without non-empty event_id', async () => {
  const prevInterval = process.env.MATRIX_SEND_INTERVAL_MS;
  process.env.MATRIX_SEND_INTERVAL_MS = '0';
  const originalFetch = globalThis.fetch;
  try {
    for (const payload of [{}, { ok: true }, { event_id: '   ' }]) {
      globalThis.fetch = (async () => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
      const res = await sendTextMessage(testConfig(), 'hello');
      assert.equal(res.ok, false);
      assert.equal(res.eventId, undefined);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (prevInterval === undefined) delete process.env.MATRIX_SEND_INTERVAL_MS; else process.env.MATRIX_SEND_INTERVAL_MS = prevInterval;
  }
});

test('transient failures record backoff (respectBackoff skips until due) while default sendPendingListings retries immediately', async () => {
  const prevInterval = process.env.MATRIX_SEND_INTERVAL_MS;
  process.env.MATRIX_SEND_INTERVAL_MS = '0';
  const originalFetch = globalThis.fetch;
  const db = new RadarDatabase(':memory:');
  try {
    const model = TARGET_MODELS[5]!;
    db.insertListing(toMatchedListing(ad({ externalId: 'bk1', url: 'https://jo.opensooq.com/ar/search/bk1' }), model));
    db.insertListing(toMatchedListing(ad({ externalId: 'bk2', url: 'https://jo.opensooq.com/ar/search/bk2' }), model));
    globalThis.fetch = (async () => new Response(JSON.stringify({ errcode: 'M_UNKNOWN', error: 'transient' }), { status: 500 })) as typeof fetch;
    const cfg = testConfig();

    const r1 = await sendPendingListings(cfg, db, 10, { respectBackoff: true });
    assert.equal(r1.attempted, 2);
    assert.equal(r1.sent, 0);
    assert.equal(r1.authFailed, false);
    const row1 = db.getUnsent(10, { respectBackoff: false }).find(r => r.external_id === 'bk1')!;
    assert.equal(row1.send_attempts, 1);
    assert.ok(row1.next_attempt_at && Date.parse(row1.next_attempt_at) > Date.now());
    assert.ok(row1.last_send_error);

    const r2 = await sendPendingListings(cfg, db, 10, { respectBackoff: true });
    assert.equal(r2.attempted, 0, 'respectBackoff must skip rows whose backoff is still in the future');
    assert.equal(db.getUnsent(10, { respectBackoff: true }).length, 0);

    // Default call ignores backoff for urgent drain / retry pass.
    const r3 = await sendPendingListings(cfg, db);
    assert.equal(r3.attempted, 2);
  } finally {
    db.close();
    globalThis.fetch = originalFetch;
    if (prevInterval === undefined) delete process.env.MATRIX_SEND_INTERVAL_MS; else process.env.MATRIX_SEND_INTERVAL_MS = prevInterval;
  }
});

test('auth failure halts pending queue safely: attempted===1 of 2, both remain unsent, authFailed=true (also 403 M_FORBIDDEN)', async () => {
  const prevInterval = process.env.MATRIX_SEND_INTERVAL_MS;
  process.env.MATRIX_SEND_INTERVAL_MS = '0';
  const prevRefresh = process.env.MATRIX_REFRESH_TOKEN;
  delete process.env.MATRIX_REFRESH_TOKEN;
  const originalFetch = globalThis.fetch;
  try {
    for (const [status, errcode, kindExpected] of [[401, 'M_UNKNOWN_TOKEN', 'auth'], [403, 'M_FORBIDDEN', 'permanent']] as const) {
      const db = new RadarDatabase(':memory:');
      const model = TARGET_MODELS[5]!;
      db.insertListing(toMatchedListing(ad({ externalId: `auth-${status}-1`, url: `https://jo.opensooq.com/ar/search/a${status}1` }), model));
      db.insertListing(toMatchedListing(ad({ externalId: `auth-${status}-2`, url: `https://jo.opensooq.com/ar/search/a${status}2` }), model));
      let calls = 0;
      globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ errcode, error: errcode }), { status }); }) as typeof fetch;
      const report = await sendPendingListings(testConfig(), db, 10);
      assert.equal(report.attempted, 1);
      assert.equal(report.authFailed, true);
      assert.equal(report.sent, 0);
      assert.equal(report.remaining, 2);
      assert.equal(calls, 1, 'queue must pause immediately after auth/permanent failure');
      const rows = db.getUnsent(10);
      assert.equal(rows.length, 2);
      assert.equal(rows.every(r => r.sent_at === null), true);
      assert.equal(rows[1]!.send_attempts, 0, 'second row was never attempted');
      db.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (prevInterval === undefined) delete process.env.MATRIX_SEND_INTERVAL_MS; else process.env.MATRIX_SEND_INTERVAL_MS = prevInterval;
    if (prevRefresh === undefined) delete process.env.MATRIX_REFRESH_TOKEN; else process.env.MATRIX_REFRESH_TOKEN = prevRefresh;
  }
});

test('OAuth refresh recovers from M_UNKNOWN_TOKEN: DB refresh token beats env, rotates bot_state, same txnId on retry', async () => {
  const prevInterval = process.env.MATRIX_SEND_INTERVAL_MS;
  const prevRefresh = process.env.MATRIX_REFRESH_TOKEN;
  process.env.MATRIX_SEND_INTERVAL_MS = '0';
  process.env.MATRIX_REFRESH_TOKEN = 'ENV_STALE_REFRESH_TOKEN_SHOULD_NOT_BE_USED';
  const originalFetch = globalThis.fetch;
  const db = new RadarDatabase(':memory:');
  try {
    db.setState('matrix_refresh_token', 'DB_REFRESH_TOKEN_OLD');
    db.setState('matrix_oidc_client_id', '01MB0DE8G1RPZW28TAY7D0KVV7');
    db.setState('matrix_token_endpoint', 'https://account.matrix.org/oauth2/token');
    const model = TARGET_MODELS[5]!;
    db.insertListing(toMatchedListing(ad({ externalId: 'rf1', url: 'https://jo.opensooq.com/ar/search/rf1' }), model));

    const txnIds: string[] = [];
    const authHeaders: string[] = [];
    const refreshBodies: URLSearchParams[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = String(input);
      if (url.includes('/oauth2/token')) {
        const params = new URLSearchParams(String(init?.body || ''));
        refreshBodies.push(params);
        return new Response(JSON.stringify({ access_token: 'NEW_ACCESS_TOKEN_ROTATED', refresh_token: 'DB_REFRESH_TOKEN_NEW', expires_in: 3600 }), { status: 200 });
      }
      const u = new URL(url);
      txnIds.push(decodeURIComponent(u.pathname.split('/').pop()!));
      const auth = new Headers(init?.headers).get('Authorization') || '';
      authHeaders.push(auth);
      if (auth === 'Bearer NEW_ACCESS_TOKEN_ROTATED') {
        return new Response(JSON.stringify({ event_id: '$recovered-event-1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid token' }), { status: 401 });
    }) as typeof fetch;

    const refreshedTokens: Array<string | undefined> = [];
    const report = await sendPendingListings(testConfig({ botToken: 'OLD_ACCESS_TOKEN' }), db, 10, {
      onTokensRefreshed: t => { refreshedTokens.push(t); }
    });
    assert.equal(report.sent, 1);
    assert.equal(report.authFailed, false);
    assert.equal(report.eventIds[0]?.eventId, '$recovered-event-1');
    assert.equal(txnIds.length, 2);
    assert.equal(txnIds[0], txnIds[1], 'retry after token refresh must reuse exact same txnId');
    assert.deepEqual(authHeaders, ['Bearer OLD_ACCESS_TOKEN', 'Bearer NEW_ACCESS_TOKEN_ROTATED']);
    assert.equal(refreshBodies.length, 1);
    assert.equal(refreshBodies[0]!.get('refresh_token'), 'DB_REFRESH_TOKEN_OLD');
    assert.equal(refreshBodies[0]!.get('grant_type'), 'refresh_token');
    assert.equal(db.getState('matrix_refresh_token'), 'DB_REFRESH_TOKEN_NEW');
    assert.equal(db.getState('matrix_access_token'), 'NEW_ACCESS_TOKEN_ROTATED');
    assert.deepEqual(refreshedTokens, ['NEW_ACCESS_TOKEN_ROTATED']);
  } finally {
    db.close();
    globalThis.fetch = originalFetch;
    if (prevInterval === undefined) delete process.env.MATRIX_SEND_INTERVAL_MS; else process.env.MATRIX_SEND_INTERVAL_MS = prevInterval;
    if (prevRefresh === undefined) delete process.env.MATRIX_REFRESH_TOKEN; else process.env.MATRIX_REFRESH_TOKEN = prevRefresh;
  }
});

test('CLI --send-pending exits 1 on permanent Matrix auth + refresh failure without leaking token values', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'crj-cli-auth-'));
  const ACCESS_PROBE = 'ACCESS_SECRET_LEAK_PROBE_111222';
  const REFRESH_PROBE = 'REFRESH_SECRET_LEAK_PROBE_333444';
  let server: http.Server | undefined;
  try {
    const dbFile = join(dir, 'cli.sqlite');
    const db = new RadarDatabase(dbFile);
    const model = TARGET_MODELS[5]!;
    db.insertListing(toMatchedListing(ad({ externalId: 'cli1', url: 'https://jo.opensooq.com/ar/search/cli1' }), model));
    db.insertListing(toMatchedListing(ad({ externalId: 'cli2', url: 'https://jo.opensooq.com/ar/search/cli2' }), model));
    db.close();

    let sawTokenEndpoint = false;
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        if (req.url?.includes('/oauth2/token')) {
          sawTokenEndpoint = true;
          if (!body.includes(encodeURIComponent(REFRESH_PROBE))) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_request' }));
            return;
          }
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid token' }));
      });
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const tsxCli = new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const entry = new URL('../src/index.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.MATRIX_SEND_DISABLED;
    Object.assign(env, {
      DB_PATH: dbFile,
      MATRIX_HOMESERVER: `http://127.0.0.1:${port}`,
      MATRIX_BOT_TOKEN: ACCESS_PROBE,
      MATRIX_REFRESH_TOKEN: REFRESH_PROBE,
      MATRIX_OIDC_CLIENT_ID: '01MB0DE8G1RPZW28TAY7D0KVV7',
      MATRIX_TOKEN_ENDPOINT: `http://127.0.0.1:${port}/oauth2/token`,
      MATRIX_SEND_INTERVAL_MS: '0',
      CHECKPOINT_PUSH: '0',
      WEBSITE_INGEST_URL: '',
      WEBSITE_INGEST_SECRET: ''
    });

    const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [tsxCli, entry, '--send-pending'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', d => { output += d.toString(); });
      child.stderr.on('data', d => { output += d.toString(); });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI child timed out: ' + output)); }, 45000);
      child.on('close', c => { clearTimeout(timer); resolve({ code: c, output }); });
      child.on('error', err => { clearTimeout(timer); reject(err); });
    });

    assert.equal(code, 1, `expected exit 1 on auth failure, got ${code}:\n${output}`);
    assert.equal(sawTokenEndpoint, true, 'child must attempt OAuth refresh using refresh token');
    assert.ok(output.includes('"authFailed": true'), output);
    assert.ok(output.includes('"attempted": 1'), 'must stop after first pending auth failure');
    assert.equal(output.includes(ACCESS_PROBE), false, 'access token must never be printed');
    assert.equal(output.includes(REFRESH_PROBE), false, 'refresh token must never be printed');

    const checkDb = new RadarDatabase(dbFile);
    const rows = checkDb.getUnsent(10);
    assert.equal(rows.length, 2);
    assert.equal(rows.every(r => r.sent_at === null), true);
    assert.equal(rows[1]!.send_attempts, 0);
    checkDb.close();
  } finally {
    if (server) await new Promise<void>(r => server!.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyEventInRoom confirms exact body in room timeline and rejects mismatches / missing events', async () => {
  const originalFetch = globalThis.fetch;
  const expectedBody = 'إعلان جديد 🚗\nرابط الإعلان: https://jo.opensooq.com/ar/search/555';
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ event_id: '$ev1', type: 'm.room.message', content: { body: expectedBody } }), { status: 200 })) as typeof fetch;
    assert.equal((await verifyEventInRoom(testConfig(), '$ev1', expectedBody)).verified, true);

    globalThis.fetch = (async () => new Response(JSON.stringify({ event_id: '$ev1', type: 'm.room.message', content: { body: 'different' } }), { status: 200 })) as typeof fetch;
    assert.equal((await verifyEventInRoom(testConfig(), '$ev1', expectedBody)).verified, false);

    globalThis.fetch = (async () => new Response(JSON.stringify({ errcode: 'M_NOT_FOUND' }), { status: 404 })) as typeof fetch;
    assert.equal((await verifyEventInRoom(testConfig(), '$missing', expectedBody)).verified, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ScanScheduler never overlaps ticks even when tick() is called concurrently', async () => {
  const originalFetch = globalThis.fetch;
  const db = new RadarDatabase(':memory:');
  let doozSearchCalls = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    if (url.includes('SearchAds')) {
      doozSearchCalls++;
      await new Promise(r => setTimeout(r, 20));
      return new Response(JSON.stringify({ ads: [doozAdObj(777001, 2024)], AdsCount: 1 }), { status: 200 });
    }
    if (url.includes('GetPublicPost')) {
      return new Response(JSON.stringify({ data: { StatusID: 16, CreatedOn: new Date(Date.now() - 120_000).toISOString() } }), { status: 200 });
    }
    await new Promise(r => setTimeout(r, 10));
    return new Response(osPage([]), { status: 200 });
  }) as typeof fetch;
  const scheduler = new ScanScheduler(testConfig({ opensooqMaxPages: 1, doozMaxPages: 1 }), db, { dryRun: true });
  try {
    await Promise.all([(scheduler as any).tick(), (scheduler as any).tick(), (scheduler as any).tick()]);
    assert.equal(doozSearchCalls, 26, 'exactly ONE 26-model scan must execute; overlapping ticks must no-op');
    scheduler.stop();
    await (scheduler as any).tick();
    assert.equal(doozSearchCalls, 26, 'stopped scheduler must not scan');
  } finally {
    scheduler.stop();
    db.close();
    globalThis.fetch = originalFetch;
  }
});

test('source-outage continuity: OpenSooq HTTP 403 failure is isolated and recorded while Dooz fresh ads still persist', async () => {
  const prevDisabled = process.env.MATRIX_SEND_DISABLED;
  process.env.MATRIX_SEND_DISABLED = '1';
  const originalFetch = globalThis.fetch;
  const db = new RadarDatabase(':memory:');
  const doozSlug = 'camry-outage-unit-1';
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    if (url.includes('opensooq.com')) {
      return new Response('Forbidden', { status: 403 });
    }
    if (url.includes('GetPublicPost')) {
      return new Response(JSON.stringify({ data: { StatusID: 16, CreatedOn: new Date(Date.now() - 5 * 60_000).toISOString() } }), { status: 200 });
    }
    if (url.includes('SearchAds')) {
      const body = JSON.parse(String(init?.body || '{}'));
      const ext = body.PageNO === 1 && body.FilterModels === TARGET_MODELS.find(m => m.key === 'toyota-camry')!.dooz.modelIds.join(',')
        ? [doozAdObj(880001, 2024)]
        : [];
      return new Response(JSON.stringify({ ads: ext, AdsCount: ext.length }), { status: 200 });
    }
    throw new Error('unexpected external call: ' + url);
  }) as typeof fetch;
  try {
    const report = await runScan(testConfig({ opensooqMaxPages: 1, doozMaxPages: 1 }), db, {
      modelKeys: ['toyota-camry'],
      sendBaseline: true, // avoid fresh-DB baseline suppression; Matrix still disabled by MATRIX_SEND_DISABLED=1
      send: true
    });
    assert.equal(report.sourceMetrics.opensooq!.okModels, 0);
    assert.equal(report.sourceMetrics.dooz!.okModels, 1);
    const health = db.getSourceHealth();
    assert.equal(health.find(r => r.source === 'opensooq')!.consecutive_failures, 1);
    assert.equal(health.find(r => r.source === 'opensooq')!.last_status_code, 403);
    assert.equal(health.find(r => r.source === 'dooz')!.consecutive_failures, 0);
    assert.ok(db.getStats().total >= 1, 'Dooz matched listing persisted despite OpenSooq outage');
    assert.equal(report.summary.sent, 0, 'MATRIX_SEND_DISABLED kill switch prevented all sends');
    assert.equal(report.authFailed, false);
    assert.ok(doozSlug.length > 0);
  } finally {
    db.close();
    globalThis.fetch = originalFetch;
    if (prevDisabled === undefined) delete process.env.MATRIX_SEND_DISABLED; else process.env.MATRIX_SEND_DISABLED = prevDisabled;
  }
});

test('additive migration on legacy SQLite preserves rows, sent_at, event_id, should_notify and passes quick_check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crj-mig-'));
  try {
    const file = join(dir, 'legacy.sqlite');
    const dbPathReal = file;
    // Build legacy schema (pre-outbox columns) using node:sqlite directly.
    const raw = new DatabaseSync(dbPathReal);
    raw.exec(`
      CREATE TABLE listings (
        id INTEGER PRIMARY KEY AUTOINCREMENT, dedup_key TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
        source TEXT NOT NULL, external_id TEXT NOT NULL, url TEXT NOT NULL, model_key TEXT NOT NULL,
        canonical_name TEXT NOT NULL, title TEXT NOT NULL, price_jod REAL NOT NULL, year INTEGER NOT NULL,
        city TEXT, first_seen_at TEXT NOT NULL, sent_at TEXT, event_id TEXT, should_notify INTEGER NOT NULL DEFAULT 1, raw_json TEXT
      );
    `);
    raw.prepare(`INSERT INTO listings (dedup_key, fingerprint, source, external_id, url, model_key, canonical_name, title, price_jod, year, first_seen_at, sent_at, event_id, should_notify)
      VALUES (?, ?, 'opensooq', '1', 'https://jo.opensooq.com/ar/search/1', 'toyota-camry', 'Toyota Camry', 'Camry', 20000, 2024, '2026-12-01T00:00:00Z', '2026-12-01T00:05:00Z', '$legacyEvent1', 1)`)
      .run('opensooq:1', 'fp1');
    raw.prepare(`INSERT INTO listings (dedup_key, fingerprint, source, external_id, url, model_key, canonical_name, title, price_jod, year, first_seen_at, should_notify)
      VALUES ('dooz:2', 'fp2', 'dooz', '2', 'https://dooz.com/2', 'toyota-camry', 'Toyota Camry', 'Camry 2', 21000, 0, '2026-12-02T00:00:00Z', 0)`)
      .run();
    raw.close();

    const migrated = new RadarDatabase(file);
    const cols = (migrated.db as any).prepare('PRAGMA table_info(listings)').all().map((c: any) => c.name);
    for (const c of ['send_txn_id', 'send_attempts', 'next_attempt_at', 'last_send_error', 'timeline_verified_at']) {
      assert.ok(cols.includes(c), `missing migrated column ${c}`);
    }
    const stats = migrated.getStats();
    assert.equal(stats.total, 2);
    assert.equal(stats.sent, 1);
    assert.equal(stats.baseline, 1);
    const r1 = (migrated.db as any).prepare("SELECT sent_at, event_id, send_attempts FROM listings WHERE dedup_key = 'opensooq:1'").get();
    assert.equal(r1.sent_at, '2026-12-01T00:05:00Z');
    assert.equal(r1.event_id, '$legacyEvent1');
    assert.equal(r1.send_attempts, 0);
    const qc = Object.values((migrated.db as any).prepare('PRAGMA quick_check').get())[0];
    assert.equal(qc, 'ok');
    migrated.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('additive migration on REAL production DB backup (opt-in via PROD_BACKUP_SQLITE) preserves all rows and sent history', { skip: !process.env.PROD_BACKUP_SQLITE }, () => {
  const backup = process.env.PROD_BACKUP_SQLITE!;
  const dir = mkdtempSync(join(tmpdir(), 'crj-prod-mig-'));
  try {
    const copy = join(dir, 'prod-copy.sqlite');
    copyFileSync(backup, copy);
    const migrated = new RadarDatabase(copy);
    const s = migrated.getStats();
    assert.equal(s.total, 1845);
    assert.equal(s.sent, 298);
    const qc = Object.values((migrated.db as any).prepare('PRAGMA quick_check').get())[0];
    assert.equal(qc, 'ok');
    migrated.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('website ingest payload is canonical bot-eligible only and batches/retries without leaking secret', async () => {
  const model = TARGET_MODELS.find(m => m.key === 'toyota-camry')!;
  const goodRow: ListingRow = {
    id: 10, dedup_key: 'opensooq:555', fingerprint: 'fp', source: 'opensooq', external_id: '555',
    url: 'https://jo.opensooq.com/ar/search/555', model_key: model.key, canonical_name: model.name,
    title: 'تويوتا كامري', price_jod: 0, year: 0, city: 'عمان', first_seen_at: '2026-12-29T05:00:00.000Z',
    sent_at: null, event_id: null
  };
  const item = rowToWebsiteItem(goodRow);
  assert.ok(item);
  assert.equal(item!.make, 'Toyota');
  assert.equal(item!.model, 'Toyota Camry');
  assert.equal(item!.year, 0);
  assert.equal(item!.priceJod, 0);
  assert.equal(item!.discoveredAt, '2026-12-29T05:00:00.000Z');
  assert.equal(item!.botEligible, true);
  assert.equal(rowToWebsiteItem({ ...goodRow, year: 2012 }), null);
  assert.equal(rowToWebsiteItem({ ...goodRow, model_key: 'unknown-model' }), null);

  const originalFetch = globalThis.fetch;
  const secret = 'UNIT_TEST_WEBSITE_SECRET_999';
  const calls: Array<{ auth: string | null; count: number }> = [];
  let firstAttemptFailed = false;
  globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const h = new Headers(init?.headers);
    const parsed = JSON.parse(String(init?.body || '{}'));
    calls.push({ auth: h.get('Authorization'), count: parsed.listings.length });
    if (calls.length === 1) {
      firstAttemptFailed = true;
      return new Response('server error', { status: 500 });
    }
    return new Response(JSON.stringify({ ok: true, inserted: parsed.listings.length }), { status: 200 });
  }) as typeof fetch;
  try {
    const items: WebsiteIngestItem[] = Array.from({ length: 205 }, (_, i) => ({ ...item!, externalId: String(600 + i) }));
    const res = await pushItemsToWebsite(items, { url: 'https://example-worker.invalid/api/ingest', secret, batchSize: 100, timeoutMs: 3000 });
    assert.equal(firstAttemptFailed, true);
    assert.equal(res.ok, true);
    assert.equal(res.pushed, 205);
    assert.equal(res.batches, 3);
    assert.ok(calls.every(c => c.auth === `Bearer ${secret}`));

    // 401: never retries, returns authError without secret in errors.
    calls.length = 0;
    globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
    const bad = await pushItemsToWebsite(items, { url: 'https://example-worker.invalid/api/ingest', secret, batchSize: 100 });
    assert.equal(bad.authError, true);
    assert.equal(bad.batches, 1);
    assert.equal(JSON.stringify(bad.errors).includes(secret), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function seedListing(db: RadarDatabase, extId: string, opts: { sentAt?: string | null; eventId?: string | null; shouldNotify?: number; year?: number } = {}): void {
  const model = TARGET_MODELS[5]!;
  const l = toMatchedListing(
    ad({ source: 'opensooq', externalId: extId, url: `https://jo.opensooq.com/ar/search/${extId}` }),
    model
  );
  db.insertListing(l, (opts.shouldNotify ?? 1) !== 0);
  if (opts.sentAt) {
    db.markSent(l.dedupKey, opts.eventId || `$ev-${extId}`);
    (db.db as any).prepare('UPDATE listings SET sent_at = ? WHERE dedup_key = ?').run(opts.sentAt, l.dedupKey);
  }
}

test('merge-sqlite.mjs merges target, live snapshot and remote without losing sent_at, flipping should_notify, or regressing newer tokens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'crj-merge-test-'));
  try {
    const targetPath = join(dir, 'target.sqlite');
    const activePath = join(dir, 'active.sqlite');
    const remotePath = join(dir, 'remote.sqlite');

    // 1) Remote (origin) DB: has 'm1' already SENT (unknown to local runner), extra 'm3' listing, OLD token expiry.
    const remoteDb = new RadarDatabase(remotePath);
    seedListing(remoteDb, '1001', { sentAt: '2026-12-29T08:00:00.000Z', eventId: '$remote-ev-1001' });
    seedListing(remoteDb, '1003', { sentAt: '2026-12-29T08:10:00.000Z', eventId: '$remote-ev-1003' });
    remoteDb.setState('matrix_access_token', 'REMOTE_OLD_AT');
    remoteDb.setState('matrix_refresh_token', 'REMOTE_OLD_RT');
    remoteDb.setState('matrix_access_expires_at', '1000');
    remoteDb.setState('remote_only_key', 'preserved');
    remoteDb.close();

    // 2) Target working DB (runner live DB):
    //    - 'm1' is pending locally (would be RE-SENT without remote merge!) -> remote sent_at must mark it sent.
    //    - 'm2' is sent locally but absent remotely -> must remain sent.
    //    - 'm4' is should_notify=0 (baseline/non-fresh) locally while remote has it should_notify=1 -> must stay 0.
    //    - NEWER rotated token locally (expires 9999999) -> must NEVER be regressed by older remote token.
    const targetDb = new RadarDatabase(targetPath);
    seedListing(targetDb, '1001', { shouldNotify: 1 }); // unsent locally!
    seedListing(targetDb, '1002', { sentAt: '2026-12-29T08:05:00.000Z', eventId: '$local-ev-1002' });
    seedListing(targetDb, '1004', { shouldNotify: 0 });
    targetDb.setState('matrix_access_token', 'LOCAL_NEWER_AT');
    targetDb.setState('matrix_refresh_token', 'LOCAL_NEWER_RT');
    targetDb.setState('matrix_access_expires_at', '9999999');
    targetDb.close();

    // 3) Active live snapshot DB: has brand-new 'm5' plus 'm4' with should_notify=1 (must not flip existing m4).
    const activeDb = new RadarDatabase(activePath);
    seedListing(activeDb, '1004', { shouldNotify: 1 });
    seedListing(activeDb, '1005', { shouldNotify: 1 });
    activeDb.close();

    // Copy remote's m4 should_notify=1 into remote file as well to verify existing-row preservation.
    const rUp = new DatabaseSync(remotePath);
    rUp.prepare("INSERT OR IGNORE INTO listings (dedup_key, fingerprint, source, external_id, url, model_key, canonical_name, title, price_jod, year, first_seen_at, should_notify) SELECT 'opensooq:1004', fingerprint, source, '1004', url, model_key, canonical_name, title, price_jod, year, first_seen_at, 1 FROM listings LIMIT 1").run();
    rUp.close();

    const script = join(process.cwd(), 'scripts', 'merge-sqlite.mjs');
    const stdout = execFileSync(process.execPath, [script, '--target', targetPath, '--active', activePath, '--remote-blob', remotePath], { encoding: 'utf8' });
    assert.ok(stdout.includes('"quickCheck":"ok"'));

    const out = new DatabaseSync(targetPath, { readOnly: true });
    const rows = out.prepare('SELECT external_id, sent_at, event_id, should_notify FROM listings ORDER BY external_id').all() as any[];
    const byExt = Object.fromEntries(rows.map(r => [String(r.external_id), r]));
    assert.equal(rows.length, 5); // 1001, 1002, 1003 (from remote), 1004, 1005 (from active) — union, none deleted
    assert.equal(byExt['1001'].sent_at, '2026-12-29T08:00:00.000Z', 'remote sent_at prevents duplicate Matrix send');
    assert.equal(byExt['1001'].event_id, '$remote-ev-1001');
    assert.equal(byExt['1002'].sent_at, '2026-12-29T08:05:00.000Z');
    assert.equal(byExt['1003'].event_id, '$remote-ev-1003');
    assert.equal(byExt['1004'].should_notify, 0, 'existing should_notify=0 must NEVER be flipped to 1');
    assert.equal(byExt['1004'].sent_at, null);
    assert.equal(byExt['1005'].should_notify, 1);
    assert.equal((out.prepare("SELECT value FROM bot_state WHERE key = 'matrix_refresh_token'").get() as any).value, 'LOCAL_NEWER_RT');
    assert.equal((out.prepare("SELECT value FROM bot_state WHERE key = 'matrix_access_token'").get() as any).value, 'LOCAL_NEWER_AT');
    assert.equal((out.prepare("SELECT value FROM bot_state WHERE key = 'remote_only_key'").get() as any).value, 'preserved');
    assert.equal(Object.values(out.prepare('PRAGMA quick_check').get()!)[0], 'ok');
    out.close();

    // Reverse direction: if remote later has NEWER token (expires 999999999), remote rotated tokens win over stale local.
    const t2 = new RadarDatabase(targetPath);
    t2.setState('matrix_access_expires_at', '5000');
    t2.setState('matrix_refresh_token', 'STALE_LOCAL_RT');
    t2.close();
    const r2 = new DatabaseSync(remotePath);
    r2.prepare("UPDATE bot_state SET value = 'NEW_REMOTE_RT' WHERE key = 'matrix_refresh_token'").run();
    r2.prepare("UPDATE bot_state SET value = '888888888' WHERE key = 'matrix_access_expires_at'").run();
    r2.close();
    execFileSync(process.execPath, [script, '--target', targetPath, '--remote-blob', remotePath], { encoding: 'utf8' });
    const out2 = new DatabaseSync(targetPath, { readOnly: true });
    assert.equal((out2.prepare("SELECT value FROM bot_state WHERE key = 'matrix_refresh_token'").get() as any).value, 'NEW_REMOTE_RT');
    out2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('push-db-checkpoint.sh end-to-end against local bare git remote pushes only data/radar.sqlite and merges concurrent remote updates (no force-push)', (t) => {
  const gitExe = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\cmd\\git.exe', process.env.GIT_BIN || ''].filter(Boolean).find(p => p && existsSync(p))
    : 'git';
  const bashBin = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe'].find(p => existsSync(p))
    : 'bash';
  if (!gitExe || !bashBin) {
    t.skip('git/bash not available on this host');
    return;
  }
  const nodeDir = join(process.execPath, '..');
  const gitDir = process.platform === 'win32' ? join(gitExe, '..', '..', 'cmd') : '';
  const pathEnv = [gitDir, nodeDir, process.env.PATH || ''].filter(Boolean).join(process.platform === 'win32' ? ';' : ':');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: pathEnv,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1'
  };
  const runGit = (cwd: string | undefined, ...args: string[]) =>
    execFileSync(gitExe, ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8' }).trim();

  const dir = mkdtempSync(join(tmpdir(), 'crj-git-cp-'));
  try {
    const originBare = join(dir, 'origin.git');
    runGit(undefined, 'init', '--bare', '--initial-branch=main', originBare);
    const seedClone = join(dir, 'seed');
    runGit(undefined, 'clone', originBare, seedClone);
    runGit(seedClone, 'checkout', '-b', 'main');
    runGit(seedClone, 'config', 'user.email', 'test@example.com');
    runGit(seedClone, 'config', 'user.name', 'Test');
    runGit(seedClone, 'config', 'core.autocrlf', 'false');

    execFileSync(process.execPath, ['-e', 'require("node:fs").mkdirSync("data", { recursive: true })'], { cwd: seedClone });
    const seedDb = new RadarDatabase(join(seedClone, 'data', 'radar.sqlite'));
    seedListing(seedDb, '5001', { sentAt: '2026-12-29T07:00:00.000Z', eventId: '$base-5001' });
    seedDb.close();
    runGit(seedClone, 'add', '-f', 'data/radar.sqlite');
    runGit(seedClone, 'commit', '-m', 'seed db');
    runGit(seedClone, 'push', 'origin', 'main');

    // Runner clone (simulating workflow checkout outside workspace).
    const runnerClone = join(dir, 'runner-db');
    runGit(undefined, 'clone', '-b', 'main', originBare, runnerClone);
    runGit(runnerClone, 'config', 'user.email', 'test@example.com');
    runGit(runnerClone, 'config', 'user.name', 'Runner');
    runGit(runnerClone, 'config', 'core.autocrlf', 'false');

    // Meanwhile ANOTHER writer pushes a concurrent commit adding sent row '5002' to origin/main.
    const otherDb = new RadarDatabase(join(seedClone, 'data', 'radar.sqlite'));
    seedListing(otherDb, '5002', { sentAt: '2026-12-29T08:30:00.000Z', eventId: '$other-5002' });
    otherDb.close();
    runGit(seedClone, 'add', '-f', 'data/radar.sqlite');
    runGit(seedClone, 'commit', '-m', 'concurrent remote send');
    runGit(seedClone, 'push', 'origin', 'main');

    // Runner live DB has unsent '5002' (would duplicate without merge!) and newly sent '5003'.
    const liveDb = new RadarDatabase(join(runnerClone, 'data', 'radar.sqlite'));
    seedListing(liveDb, '5002');
    seedListing(liveDb, '5003', { sentAt: '2026-12-29T08:31:00.000Z', eventId: '$runner-5003' });
    liveDb.close();

    const posix = (p: string) => p.replace(/\\/g, '/');
    const scriptPosix = posix(join(process.cwd(), 'scripts', 'push-db-checkpoint.sh'));
    const scriptEnv: NodeJS.ProcessEnv = {
      ...env,
      CHECKPOINT_PUSH: '1',
      CHECKPOINT_SKIP_REMOTE_CHECK: '1',
      DB_DIR: posix(runnerClone),
      DB_PATH: posix(join(runnerClone, 'data', 'radar.sqlite')),
      ACTIVE_DB: posix(join(runnerClone, 'data', 'radar.sqlite')),
      DATA_BRANCH: 'main',
      RUNNER_TEMP: posix(dir)
    };
    const out = execFileSync(bashBin, [scriptPosix], { env: scriptEnv, encoding: 'utf8' });
    assert.ok(out.includes('pushed data/radar.sqlite'), out);

    // Fresh clone from bare origin verifies pushed SQLite integrity and merged sent rows.
    const verifyClone = join(dir, 'verify');
    runGit(undefined, 'clone', '-b', 'main', originBare, verifyClone);
    const vdb = new DatabaseSync(join(verifyClone, 'data', 'radar.sqlite'), { readOnly: true });
    assert.equal(Object.values(vdb.prepare('PRAGMA quick_check').get()!)[0], 'ok');
    assert.equal((vdb.prepare('SELECT COUNT(*) c FROM listings').get() as any).c, 3);
    assert.equal((vdb.prepare('SELECT COUNT(*) c FROM listings WHERE sent_at IS NOT NULL').get() as any).c, 3);
    assert.equal((vdb.prepare("SELECT event_id FROM listings WHERE external_id = '5002'").get() as any).event_id, '$other-5002');
    assert.equal((vdb.prepare("SELECT event_id FROM listings WHERE external_id = '5003'").get() as any).event_id, '$runner-5003');
    vdb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('seedBotStateTokens: single rotator, known-expiry access token preference, secret rotation re-seed, kill switch', () => {
  const env = {
    MATRIX_BOT_TOKEN: 'ENV_ACCESS_1',
    MATRIX_REFRESH_TOKEN: 'ENV_REFRESH_1',
    MATRIX_OIDC_CLIENT_ID: '01MB0DE8G1RPZW28TAY7D0KVV7'
  };
  const db = new RadarDatabase(':memory:');
  try {
    // 1) Empty bot_state seeds refresh token and env access token.
    const r1 = seedBotStateTokens(db, env);
    assert.equal(r1.botToken, 'ENV_ACCESS_1');
    assert.equal(db.getState('matrix_refresh_token'), 'ENV_REFRESH_1');
    assert.ok(db.getState('matrix_refresh_token_env_fp'));

    // 2) MAS rotates refresh token in DB during run -> subsequent runs with SAME env secret keep DB token.
    db.setState('matrix_refresh_token', 'ROTATED_BY_MAS_RT_2');
    db.setState('matrix_access_token', 'ROTATED_ACCESS_AT_2');
    db.setState('matrix_access_expires_at', String(Date.now() + 3600_000));
    const r2 = seedBotStateTokens(db, env);
    assert.equal(db.getState('matrix_refresh_token'), 'ROTATED_BY_MAS_RT_2', 'unchanged env secret must never clobber rotated DB refresh token');
    assert.equal(r2.botToken, 'ROTATED_ACCESS_AT_2', 'known-unexpired DB access token beats env secret');
    assert.equal(r2.refreshReSeeded, false);

    // 3) Operator explicitly rotates GitHub MATRIX_REFRESH_TOKEN secret -> re-seeds bot_state once and uses fresh env pair.
    const envNew = { ...env, MATRIX_BOT_TOKEN: 'ENV_ACCESS_NEW', MATRIX_REFRESH_TOKEN: 'ENV_REFRESH_NEW' };
    const r3 = seedBotStateTokens(db, envNew);
    assert.equal(r3.refreshReSeeded, true);
    assert.equal(db.getState('matrix_refresh_token'), 'ENV_REFRESH_NEW');
    assert.equal(r3.botToken, 'ENV_ACCESS_NEW');
    // Next run with envNew again -> refreshReSeeded false, DB token still wins (and MAS rotations continue).
    const r4 = seedBotStateTokens(db, envNew);
    assert.equal(r4.refreshReSeeded, false);

    // 4) Legacy DB access token with NO expires_at never masks fresh env MATRIX_BOT_TOKEN.
    db.setState('matrix_access_token', 'LEGACY_NO_EXPIRY_TOKEN');
    db.setState('matrix_access_expires_at', '');
    const r5 = seedBotStateTokens(db, envNew);
    assert.equal(r5.botToken, 'ENV_ACCESS_NEW');

    // 5) Kill switch beats everything, returns empty botToken.
    const r6 = seedBotStateTokens(db, { ...envNew, MATRIX_SEND_DISABLED: '1' });
    assert.equal(r6.botToken, '');
  } finally {
    db.close();
  }
});
