// Vercel Serverless Function: /api/proxy
// Meneruskan request ke Twelve Data / Finnhub dengan API key dari
// Environment Variables (di-set di dashboard Vercel). Key tidak pernah
// dikirim ke client — browser hanya memanggil endpoint ini.
//
// CACHE SERVER-SIDE (in-memory, shared ke SEMUA pengunjung):
// Ini kunci hemat kuota. Sebelumnya tiap browser fetch langsung ke upstream
// setiap auto-scan -> N pengunjung = N x request meski minta data yang sama
// persis (symbol+interval sama). Sekarang: request pertama yang isi cache,
// request berikutnya (dari visitor manapun) selama TTL belum habis akan
// dilayani dari cache tanpa menyentuh upstream sama sekali.
//
// Catatan: cache ini hidup selama instance serverless "warm" (sama seperti
// presence tracker di bawah) — bukan persisten lintas cold-start, tapi
// cukup untuk menekan request harian secara signifikan pada traffic kecil.
 
const PRESENCE_TTL_MS = 90 * 1000;
const visitors = globalThis.__dtVisitors || (globalThis.__dtVisitors = new Map());
function cleanupVisitors() {
  const now = Date.now();
  for (const [id, ts] of visitors) if (now - ts > PRESENCE_TTL_MS) visitors.delete(id);
}
 
const cacheStore = globalThis.__dtCache || (globalThis.__dtCache = new Map());
// In-flight dedupe: kalau 2+ request identik (key sama) datang BARENGAN sebelum
// yang pertama selesai, request ke-2 dst nunggu promise yang sama alih-alih
// ikut fetch ke upstream lagi -- kasus nyata: banyak visitor auto-scan pair
// yang sama persis di detik yang hampir bersamaan.
const inFlight = globalThis.__dtInFlight || (globalThis.__dtInFlight = new Map());

async function fetchUpstream(url, timeoutMs=10000, headers={}){
  const ac=new AbortController();
  const timer=setTimeout(()=>ac.abort(), timeoutMs);
  try{ return await fetch(url, { signal:ac.signal, headers }); }
  finally{ clearTimeout(timer); }
}
// Yahoo Finance menolak request tanpa User-Agent browser (balikin 999/429) -> di-set manual.
const YAHOO_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' };
 
function todayKey() {
  return new Date().toISOString().slice(0, 10);
}
const QUOTA_LIMIT_TD = 800; // free tier Twelve Data (referensi tampilan saja, bukan hard-limit dari sisi kita)
const quota = globalThis.__dtQuota || (globalThis.__dtQuota = { td: 0, fh: 0, mx: 0, day: todayKey() });
function bumpQuota(provider) {
  const tk = todayKey();
  if (quota.day !== tk) { quota.td = 0; quota.fh = 0; quota.mx = 0; quota.day = tk; }
  if (provider === 'td') quota.td++;
  else if (provider === 'fh') quota.fh++;
  else if (provider === 'mx') quota.mx++;
}
 
function pruneCache(now) {
  if (cacheStore.size <= 200) return;
  for (const [k, v] of cacheStore) {
    if (now - v.ts > 6 * 60 * 60 * 1000) cacheStore.delete(k);
  }
  while (cacheStore.size > 200) {
    const firstKey = cacheStore.keys().next().value;
    if (!firstKey) break;
    cacheStore.delete(firstKey);
  }
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .trim();
}

function parseRssItems(xmlText) {
  const items = [];
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xmlText)) !== null && items.length < 60) {
    const block = m[1];
    const getTag = (tag) => {
      const tm = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
      return tm ? decodeXmlEntities(tm[1]) : '';
    };
    let title = getTag('title');
    const link = getTag('link');
    const pubDate = getTag('pubDate');
    const source = getTag('source') || 'Google News';
    if (source && title.endsWith(' - ' + source)) {
      title = title.slice(0, -(source.length + 3)).trim();
    }
    if (title && link) {
      const ts = Date.parse(pubDate);
      items.push({ headline: title, url: link, source, ts: Number.isFinite(ts) ? ts : Date.now() });
    }
  }
  return items;
}

const YAHOO_CANDLE_TTL = {
  '1m': 60 * 1000,
  '5m': 60 * 1000,
  '15m': 5 * 60 * 1000,
  '60m': 15 * 60 * 1000,
  '1h': 15 * 60 * 1000,
  '1d': 6 * 60 * 60 * 1000,
};

// TTL (ms) per jenis data. Timeframe besar -> TTL lebih panjang, karena candle
// baru memang belum terbentuk secepat itu. Ini yang paling menentukan total
// request/hari: makin panjang TTL relatif ke periode candle, makin hemat.
const TD_CANDLE_TTL = {
  '1min': 90 * 1000,
  '5min': 5 * 60 * 1000,
  '15min': 10 * 60 * 1000,
  '1h': 30 * 60 * 1000,
  '4h': 60 * 60 * 1000,
  '1day': 6 * 60 * 60 * 1000,
};
function ttlFor(provider, endpoint, params) {
  if (provider === 'td') {
    if (endpoint === 'time_series') {
      const outputsize = +(params.outputsize || 0);
      if (outputsize && outputsize <= 3) return 6 * 60 * 60 * 1000; // dipakai untuk pivot harian
      return TD_CANDLE_TTL[params.interval] || 5 * 60 * 1000;
    }
    if (endpoint === 'quote') return 45 * 1000;
    return 60 * 1000;
  }
  if (provider === 'fh') {
    if (endpoint === 'news') return 5 * 60 * 1000;
    if (endpoint === 'stock/metric') return 6 * 60 * 60 * 1000;
    if (endpoint === 'forex/candle' || endpoint === 'stock/candle') {
      return FH_CANDLE_TTL[params.resolution] || 5 * 60 * 1000;
    }
    return 2 * 60 * 1000;
  }
  if (provider === 'mx' || provider === 'gnews') {
    return 5 * 60 * 1000; // news, sama seperti Finnhub
  }
  if (provider === 'cot') {
    return 12 * 60 * 60 * 1000; // CFTC COT cuma update mingguan (Jumat) -> cache lama aman
  }
  if (provider === 'yahoo') {
    return YAHOO_CANDLE_TTL[params.interval] || 60 * 1000;
  }
  return 60 * 1000;
}
// TTL candle Finnhub per resolution (string resolusi Finnhub: 1/5/15/60/D)
const FH_CANDLE_TTL = {
  '1': 90 * 1000,
  '5': 5 * 60 * 1000,
  '15': 10 * 60 * 1000,
  '60': 30 * 60 * 1000,
  'D': 6 * 60 * 60 * 1000,
};
 
function cacheKey(provider, endpoint, params) {
  const sortedKeys = Object.keys(params).sort();
  const parts = sortedKeys.map(k => `${k}=${params[k]}`);
  return `${provider}|${endpoint}|${parts.join('&')}`;
}
 
export default async function handler(req, res) {
  const { provider, endpoint, ...rest } = req.query;
 
  if (provider === 'presence') {
    const { action, id } = req.query;
    cleanupVisitors();
    if (action === 'ping') {
      if (id) visitors.set(id, Date.now());
      return res.status(200).json({ ok: true, count: visitors.size });
    }
    if (action === 'count') {
      return res.status(200).json({ count: visitors.size });
    }
    return res.status(400).json({ error: 'action presence tidak dikenal (pakai "ping" atau "count").' });
  }
 
  if (provider === 'quota') {
    const tk = todayKey();
    if (quota.day !== tk) { quota.td = 0; quota.fh = 0; quota.mx = 0; quota.day = tk; }
    return res.status(200).json({ td: quota.td, fh: quota.fh, mx: quota.mx, day: quota.day, limit: QUOTA_LIMIT_TD });
  }
 
  const wrap = (d, meta) => Array.isArray(d) ? d : { ...d, _cacheMeta: meta }; // array (mis. CFTC / Finnhub news) jangan di-spread, rusak strukturnya

  if (!provider || (!endpoint && provider !== 'cot' && provider !== 'yahoo' && provider !== 'gnews')) {
    return res.status(400).json({ error: 'Parameter provider & endpoint wajib diisi.' });
  }
  if (provider !== 'td' && provider !== 'fh' && provider !== 'mx' && provider !== 'cot' && provider !== 'yahoo' && provider !== 'gnews') {
    return res.status(400).json({ error: 'Provider tidak dikenal (pakai "td", "fh", "mx", "cot", "yahoo", atau "gnews").' });
  }
  const endpointKey = endpoint || (provider === 'yahoo' ? 'chart' : provider === 'gnews' ? 'rss' : 'cot');

  const key = cacheKey(provider, endpointKey, rest);
  const now = Date.now();
  const cached = cacheStore.get(key);
  const ttl = ttlFor(provider, endpointKey, rest);

  if (cached && (now - cached.ts) < ttl) {
    return res.status(200).json(wrap(cached.data, { cached: true, ageMs: now - cached.ts }));
  }

  let url;
  if (provider === 'td') {
    const qs = new URLSearchParams({ ...rest, apikey: process.env.TWELVEDATA_KEY || '' });
    url = `https://api.twelvedata.com/${endpoint}?${qs.toString()}`;
  } else if (provider === 'fh') {
    const qs = new URLSearchParams({ ...rest, token: process.env.FINNHUB_KEY || '' });
    url = `https://finnhub.io/api/v1/${endpoint}?${qs.toString()}`;
  } else if (provider === 'cot') {
    // CFTC Commitment of Traders (Legacy Futures Only, Socrata Open Data).
    // Data publik, TIDAK butuh API key -> aman & gratis selamanya.
    // rest.market = nama kontrak persis (market_and_exchange_names di CFTC),
    // rest.limit = jumlah baris (2 = minggu ini + minggu lalu, buat hitung delta).
    const market = rest.market || '';
    const limit = rest.limit || '2';
    const where = encodeURIComponent(`market_and_exchange_names='${market}'`);
    url = `https://publicreporting.cftc.gov/resource/6dca-aqww.json?$where=${where}&$order=report_date_as_yyyy_mm_dd DESC&$limit=${limit}`;
  } else if (provider === 'yahoo') {
    // Yahoo Finance chart API, data publik tanpa API key. Dipakai untuk DXY, VIX,
    // rasio Gold/Silver, serta fallback candle/quote saat kuota TD habis.
    const symbol = rest.symbol || 'DX-Y.NYB';
    const interval = rest.interval || '5m';
    const range = rest.range || '1d';
    url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${encodeURIComponent(interval)}&range=${encodeURIComponent(range)}`;
  } else if (provider === 'gnews') {
    // Google News RSS publik (tanpa API key) -> pelengkap Finnhub supaya panel berita selalu penuh.
    const q = rest.q || 'forex OR gold OR "interest rate" OR fed OR nasdaq OR inflation when:6d';
    url = `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en-US&gl=US&ceid=US:en`;
  } else {
    // Marketaux: opsional. Kalau MARKETAUX_KEY belum di-set di Vercel env,
    // sengaja dibalikin error supaya client (fetchMarketauxNews) gagal dengan
    // rapi dan di-skip oleh Promise.allSettled — situs tetap jalan normal
    // hanya pakai Finnhub + gnews saja.
    if (!process.env.MARKETAUX_KEY) {
      return res.status(200).json({ error: 'MARKETAUX_KEY belum di-set, sumber ini dilewati.' });
    }
    const qs = new URLSearchParams({ ...rest, api_token: process.env.MARKETAUX_KEY });
    url = `https://api.marketaux.com/v1/${endpoint}?${qs.toString()}`;
  }

  // Kalau ada request identik yang lagi in-flight (key sama), ikut nunggu promise itu
  // alih-alih ikut fetch baru ke upstream -- kasus nyata: banyak visitor auto-scan
  // pair yang sama persis nyaris berbarengan.
  if (inFlight.has(key)) {
    try {
      const data = await inFlight.get(key);
      return res.status(200).json(wrap(data, { cached: false, ageMs: 0, deduped: true }));
    } catch (e) { /* request yg di-dedupe gagal -> lanjut coba fetch sendiri di bawah */ }
  }

  const doFetch = (async () => {
    const headers = (provider === 'yahoo' || provider === 'gnews') ? YAHOO_HEADERS : {};
    const upstream = await fetchUpstream(url, 10000, headers);
    const text = await upstream.text();

    if (provider === 'gnews') {
      if (!upstream.ok) {
        throw Object.assign(new Error('upstream_error'), { data: { error: `Google News RSS HTTP ${upstream.status}` }, status: upstream.status });
      }
      const items = parseRssItems(text);
      if (!items.length) {
        throw Object.assign(new Error('upstream_error'), { data: { error: 'RSS Google News kosong.' }, status: 502 });
      }
      const rssData = { items };
      pruneCache(Date.now());
      cacheStore.set(key, { ts: Date.now(), data: rssData });
      return rssData;
    }

    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw Object.assign(new Error('upstream_error'), {
        data: { error: `Upstream mengembalikan respons non-JSON (HTTP ${upstream.status}).` },
        status: upstream.status >= 400 ? upstream.status : 502
      });
    }

    const isError = !upstream.ok || (data && (data.status === 'error' || data.error || (data.chart && data.chart.error)));
    if (!isError) {
      pruneCache(Date.now());
      cacheStore.set(key, { ts: Date.now(), data });
      bumpQuota(provider);
      return data;
    }
    throw Object.assign(new Error('upstream_error'), { data, status: upstream.status >= 400 ? upstream.status : 502 });
  })();
  inFlight.set(key, doFetch);

  try {
    const data = await doFetch;
    return res.status(200).json(wrap(data, { cached: false, ageMs: 0 }));
  } catch (e) {
    // Upstream error/timeout -> kalau ada cache lama (meski sudah expired), pakai itu
    // daripada nampilin error ke user. Lebih baik data agak basi daripada tidak ada sama sekali.
    if (cached) {
      return res.status(200).json(wrap(cached.data, { cached: true, stale: true, ageMs: now - cached.ts }));
    }
    if (e.data) return res.status(e.status || 500).json(e.data);
    return res.status(500).json({ error: 'Gagal fetch upstream: ' + e.message });
  } finally {
    inFlight.delete(key);
  }
}
