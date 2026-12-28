import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { TargetModel } from './types.js';

/** Loads a local .env file without overriding already-set environment variables. */
export function loadDotEnv(path = resolve(process.cwd(), '.env')): void {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

/** Word-boundary regex that works for both Latin and Arabic tokens after normalization. */
function word(alternatives: string): RegExp {
  return new RegExp(`(?:^|[^a-z0-9])(?:${alternatives})(?:$|[^a-z0-9])`, 'i');
}

const BRAND_BYD = word('byd|بي\\s*واي\\s*دي|بي\\s*و\\s*اي\\s*دي|باي\\s*دي');
const BRAND_VW = word('volkswagen|vw|فولكس\\s*فاجن|فولكس\\s*واغن|فوكس\\s*فاجن');
const BRAND_MB = word('mercedes(?:-benz)?|مرسيدس');
const BRAND_JETOUR = word('jetour|جيتور');
const BRAND_BMW = word('bmw|بي\\s*ام\\s*دبليو|بي\\s*ام\\s*دي\\s*بليو');
const BRAND_TOYOTA = word('toyota|تويوتا');

/**
 * The exact 25 requested models.
 * Dooz IDs were discovered from the live public taxonomy endpoint
 * `POST https://api.dooz.com/api/Post/getSearchData` (not guessed).
 */
export const TARGET_MODELS: readonly TargetModel[] = [
  {
    key: 'byd-song-plus-champion',
    name: 'BYD Song Plus Champion',
    brand: 'BYD',
    openSooqQuery: 'BYD Song Plus Champion',
    openSooqQueries: ['BYD Song Plus Champion', 'BYD Song Plus', 'سونج بلس شامبيون'],
    dooz: { makeId: '78', modelIds: ['3305'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('song\\s*plus|سونج\\s*بلس|سونغ\\s*بلس|سونج\\s*بلاس|سونغ\\s*بلاس')],
    requirePatterns: [/(?:champion|شامبيون|تشامبيون|كمبيون)/i],
    rejectPatterns: [/(?:seal\s*u|سيل\s*يو|سيال\s*يو)/i]
  },
  {
    key: 'byd-seal-u',
    name: 'BYD Seal U',
    brand: 'BYD',
    openSooqQuery: 'BYD Seal U',
    openSooqQueries: ['BYD Seal U', 'بي واي دي سيل يو', 'BYD Seal-U'],
    dooz: { makeId: '78', modelIds: ['3880'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('seal\\s*u|سيل\\s*يو|سيال\\s*يو')],
    rejectPatterns: [/(?:seal\s*0?[567]|sealion|sea\s*lion)/i]
  },
  {
    key: 'byd-yuan-plus',
    name: 'BYD Yuan Plus',
    brand: 'BYD',
    openSooqQuery: 'BYD Yuan Plus',
    openSooqQueries: ['BYD Yuan Plus', 'يوان بلس', 'BYD Yuan'],
    dooz: { makeId: '78', modelIds: ['3284'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('yuan\\s*plus|يوان\\s*بلس|يوان\\s*بلاس')],
    rejectPatterns: [word('yuan\\s*up|يوان\\s*اب')]
  },
  {
    key: 'byd-qin-plus',
    name: 'BYD Qin Plus',
    brand: 'BYD',
    openSooqQuery: 'BYD Qin Plus',
    openSooqQueries: ['BYD Qin Plus', 'بي واي دي تشين بلس', 'BYD Qin'],
    dooz: { makeId: '78', modelIds: ['3359', '3594'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('qin\\s*plus|chin\\s*plus|چين\\s*بلس|جين\\s*بلس|كين\\s*بلس')],
    rejectPatterns: [word('qin\\s*l|qin\\s*pro|چين\\s*ال|جين\\s*ال')]
  },
  {
    key: 'byd-destroyer-05',
    name: 'BYD Destroyer 05',
    brand: 'BYD',
    openSooqQuery: 'BYD Destroyer 05',
    openSooqQueries: ['BYD Destroyer 05', 'ديستروير 05', 'BYD Destroyer'],
    dooz: { makeId: '78', modelIds: ['3627'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('destroyer\\s*0?5|دستروير\\s*0?5|ديستروير\\s*0?5')]
  },
  {
    key: 'byd-seal',
    name: 'BYD Seal',
    brand: 'BYD',
    openSooqQuery: 'BYD Seal',
    openSooqQueries: ['BYD Seal', 'بي واي دي سيل', 'BYD سيل'],
    dooz: { makeId: '78', modelIds: ['3421'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('seal|seel|سيل|سييل|سيال')],
    rejectPatterns: [/(?:(?:seal|seel|سيل|سييل|سيال)\s*[-_]?\s*(?:u|0?[567]|dm)\b|sealion|sea\s*lion|سيليون|سيل\s*ليون)/i]
  },
  {
    key: 'byd-seagull',
    name: 'BYD Seagull',
    brand: 'BYD',
    openSooqQuery: 'BYD Seagull',
    openSooqQueries: ['BYD Seagull', 'بي واي دي سيجال', 'Seagull'],
    dooz: { makeId: '78', modelIds: ['3380'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('seagull|سيجال|ساجل|سيغول')]
  },
  {
    key: 'byd-dolphin',
    name: 'BYD Dolphin',
    brand: 'BYD',
    openSooqQuery: 'BYD Dolphin',
    openSooqQueries: ['BYD Dolphin', 'دولفين BYD', 'بي واي دي دولفين'],
    dooz: { makeId: '78', modelIds: ['3267'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('dolphin|دولفين|دولفن')],
    rejectPatterns: [word('dolphin\\s*surf')]
  },
  {
    key: 'byd-song-l',
    name: 'BYD Song L',
    brand: 'BYD',
    openSooqQuery: 'BYD Song L',
    openSooqQueries: ['BYD Song L', 'سونج ال', 'BYD SongL'],
    dooz: { makeId: '78', modelIds: ['3471'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('song\\s*l(?!\\w)|سونج\\s*ال|سونغ\\s*ال')],
    rejectPatterns: [word('song\\s*l\\s*dm|سونج\\s*ال\\s*dm')]
  },
  {
    key: 'byd-han',
    name: 'BYD Han',
    brand: 'BYD',
    openSooqQuery: 'BYD Han',
    openSooqQueries: ['BYD Han', 'بي واي دي هان', 'BYD هان'],
    dooz: { makeId: '78', modelIds: ['3303'] },
    brandPattern: BRAND_BYD,
    modelPatterns: [word('han|هان')],
    rejectPatterns: [word('han\\s*dm|هان\\s*dm')]
  },
  {
    key: 'vw-id4',
    name: 'Volkswagen ID.4',
    brand: 'Volkswagen',
    openSooqQuery: 'Volkswagen ID.4',
    openSooqQueries: ['Volkswagen ID.4', 'VW ID4', 'فولكس فاجن ID4', 'ID 4'],
    dooz: { makeId: '41', modelIds: ['3076'] },
    brandPattern: BRAND_VW,
    modelPatterns: [word('id\\.?\\s*4|ايدي\\s*4')]
  },
  {
    key: 'vw-id6',
    name: 'Volkswagen ID.6',
    brand: 'Volkswagen',
    openSooqQuery: 'Volkswagen ID.6',
    openSooqQueries: ['Volkswagen ID.6', 'VW ID6', 'فولكس فاجن ID6', 'ID 6'],
    dooz: { makeId: '41', modelIds: ['3027'] },
    brandPattern: BRAND_VW,
    modelPatterns: [word('id\\.?\\s*6|ايدي\\s*6')]
  },
  {
    key: 'mercedes-c-class',
    name: 'Mercedes-Benz C-Class',
    brand: 'Mercedes-Benz',
    openSooqQuery: 'Mercedes C-Class',
    openSooqQueries: ['Mercedes C-Class', 'مرسيدس C', 'Mercedes C200', 'C300 Mercedes'],
    dooz: { makeId: '28', modelIds: ['2791', '2793', '2794', '2795', '2796', '2797', '2800', '2801', '2805', '3255', '3505'] },
    brandPattern: BRAND_MB,
    modelPatterns: [word('c[- ]?class|فئه\\s*سي|c\\s*1[68]0|c\\s*2[0-5]0|c\\s*3[05]0|c\\s*220|c\\s*230|c\\s*280|c\\s*320')],
    rejectPatterns: [word('glc|amg|clk|slc|clc')]
  },
  {
    key: 'mercedes-e-class',
    name: 'Mercedes-Benz E-Class',
    brand: 'Mercedes-Benz',
    openSooqQuery: 'Mercedes E-Class',
    openSooqQueries: ['Mercedes E-Class', 'مرسيدس E', 'Mercedes E200', 'E300 Mercedes'],
    dooz: { makeId: '28', modelIds: ['2820', '2822', '2823', '2825', '2826', '2828', '2830', '2832', '2833', '2835', '2836', '2837', '3438', '4224', '4254'] },
    brandPattern: BRAND_MB,
    modelPatterns: [word('e[- ]?class|فئه\\s*اي|e\\s*2[0-5]0|e\\s*3[0-5]0|e\\s*4[05]0')],
    rejectPatterns: [word('gle|amg|eqe|slc|clc')]
  },
  {
    key: 'jetour-t2-hybrid',
    name: 'Jetour T2 Hybrid',
    brand: 'Jetour',
    openSooqQuery: 'Jetour T2 Hybrid',
    openSooqQueries: ['Jetour T2 Hybrid', 'جيتور T2 هايبرد', 'Jetour T2'],
    dooz: { makeId: '144', modelIds: ['3570'] },
    brandPattern: BRAND_JETOUR,
    modelPatterns: [word('t2|تي\\s*2')],
    requirePatterns: [/(?:hybrid|هايبرد|هايدرد|هجين|phev|بلج)/i]
  },
  {
    key: 'jetour-t2',
    name: 'Jetour T2',
    brand: 'Jetour',
    openSooqQuery: 'Jetour T2',
    openSooqQueries: ['Jetour T2', 'جيتور T2', 'Jetour تي 2'],
    dooz: { makeId: '144', modelIds: ['3570'] },
    brandPattern: BRAND_JETOUR,
    modelPatterns: [word('t2|تي\\s*2')],
    rejectPatterns: [/(?:hybrid|هايبرد|هايدرد|هجين|phev|بلج)/i]
  },
  {
    key: 'bmw-i3',
    name: 'BMW i3',
    brand: 'BMW',
    openSooqQuery: 'BMW i3',
    openSooqQueries: ['BMW i3', 'بي ام دبليو i3', 'BMW i 3'],
    dooz: { makeId: '5', modelIds: ['2876'] },
    brandPattern: BRAND_BMW,
    modelPatterns: [word('i3|اي\\s*3')],
    rejectPatterns: [word('i3\\s*rex|اي\\s*3\\s*rex')]
  },
  {
    key: 'bmw-i4',
    name: 'BMW i4',
    brand: 'BMW',
    openSooqQuery: 'BMW i4',
    openSooqQueries: ['BMW i4', 'بي ام دبليو i4', 'BMW i 4'],
    dooz: { makeId: '5', modelIds: ['3226', '3250', '3360'] },
    brandPattern: BRAND_BMW,
    modelPatterns: [word('i4|اي\\s*4')]
  },
  {
    key: 'bmw-530e',
    name: 'BMW 530e',
    brand: 'BMW',
    openSooqQuery: 'BMW 530e',
    openSooqQueries: ['BMW 530e', 'BMW 530 e', 'بي ام دبليو 530e'],
    dooz: { makeId: '5', modelIds: ['2765'] },
    brandPattern: BRAND_BMW,
    modelPatterns: [word('530\\s*e')]
  },
  {
    key: 'toyota-bz3',
    name: 'Toyota bZ3',
    brand: 'Toyota',
    openSooqQuery: 'Toyota bZ3',
    openSooqQueries: ['Toyota bZ3', 'تويوتا bZ3', 'Toyota bz 3'],
    dooz: { makeId: '43', modelIds: ['3407'] },
    brandPattern: BRAND_TOYOTA,
    modelPatterns: [word('bz3|بي\\s*زي\\s*3|باي\\s*زي\\s*3')]
  },
  {
    key: 'toyota-bz4',
    name: 'Toyota bZ4',
    brand: 'Toyota',
    openSooqQuery: 'Toyota bZ4',
    openSooqQueries: ['Toyota bZ4', 'تويوتا bZ4', 'Toyota bZ4X'],
    dooz: { makeId: '43', modelIds: ['3285'] },
    brandPattern: BRAND_TOYOTA,
    modelPatterns: [word('bz4(?:x)?|بي\\s*زي\\s*4|باي\\s*زي\\s*4')]
  },
  {
    key: 'toyota-highlander',
    name: 'Toyota Highlander',
    brand: 'Toyota',
    openSooqQuery: 'Toyota Highlander',
    openSooqQueries: ['Toyota Highlander', 'تويوتا هايلاندر', 'هايلاندر'],
    dooz: { makeId: '43', modelIds: ['159'] },
    brandPattern: BRAND_TOYOTA,
    modelPatterns: [word('highlander|هايلاندر|هاي\\s*لاندر')],
    rejectPatterns: [word('grand\\s*highlander|جراند\\s*هايلاندر')]
  },
  {
    key: 'toyota-rav4',
    name: 'Toyota RAV4',
    brand: 'Toyota',
    openSooqQuery: 'Toyota RAV4',
    openSooqQueries: ['Toyota RAV4', 'تويوتا راف فور', 'RAV4'],
    dooz: { makeId: '43', modelIds: ['2502'] },
    brandPattern: BRAND_TOYOTA,
    modelPatterns: [word('rav4|راف\\s*4|راڤ\\s*4|راف\\s*فور')]
  },
  {
    key: 'toyota-corolla',
    name: 'Toyota Corolla',
    brand: 'Toyota',
    openSooqQuery: 'Toyota Corolla',
    openSooqQueries: ['Toyota Corolla', 'تويوتا كورولا', 'كورولا'],
    dooz: { makeId: '43', modelIds: ['145'] },
    brandPattern: BRAND_TOYOTA,
    modelPatterns: [word('corolla|كورولا|كارولا')],
    rejectPatterns: [word('corolla\\s*cross|كورولا\\s*كروس|كورولا\\s*كرس')]
  },
  {
    key: 'toyota-camry',
    name: 'Toyota Camry',
    brand: 'Toyota',
    openSooqQuery: 'Toyota Camry',
    openSooqQueries: ['Toyota Camry', 'تويوتا كامري', 'كامري'],
    dooz: { makeId: '43', modelIds: ['138'] },
    brandPattern: BRAND_TOYOTA,
    modelPatterns: [word('camry|كامري')]
  },
  {
    key: 'toyota-chr',
    name: 'Toyota C-HR',
    brand: 'Toyota',
    openSooqQuery: 'Toyota C-HR',
    openSooqQueries: ['Toyota C-HR', 'تويوتا CHR', 'C HR Toyota'],
    dooz: { makeId: '43', modelIds: ['44'] },
    brandPattern: BRAND_TOYOTA,
    modelPatterns: [word('c[- ]?hr|سي\\s*اتش\\s*ار|سي\\s*اچ\\s*ار')]
  }
];

export interface AppConfig {
  homeserver: string;
  botToken: string;
  roomId: string;
  recipient: string;
  scanIntervalMinutes: number;
  dbPath: string;
  opensooqMaxPages: number;
  doozMaxPages: number;
  requestTimeoutMs: number;
  sendTestMessage: boolean;
  sendBaseline: boolean;
}

export function getConfig(): AppConfig {
  const num = (value: string | undefined, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  return {
    homeserver: (process.env.MATRIX_HOMESERVER || 'https://matrix.org').replace(/\/+$/, ''),
    botToken: process.env.MATRIX_BOT_TOKEN || '',
    roomId: process.env.MATRIX_ROOM_ID || '!nja5b3x_ppQLWC9wYCi7lgvUFx6_EB80WsuvDnNr6Tc',
    recipient: process.env.MATRIX_RECIPIENT || '@naser.toha:matrix.org',
    scanIntervalMinutes: num(process.env.SCAN_INTERVAL_MINUTES, 15),
    dbPath: process.env.DB_PATH || resolve(process.cwd(), 'data/radar.sqlite'),
    opensooqMaxPages: Math.min(5, Math.max(1, Math.floor(num(process.env.OPENSOOQ_MAX_PAGES, 2)))),
    doozMaxPages: Math.min(20, Math.max(1, Math.floor(num(process.env.DOOZ_MAX_PAGES, 4)))),
    requestTimeoutMs: num(process.env.REQUEST_TIMEOUT_MS, 20000),
    sendTestMessage: process.env.SEND_TEST_MESSAGE === 'true',
    sendBaseline: process.env.SEND_BASELINE === 'true'
  };
}
