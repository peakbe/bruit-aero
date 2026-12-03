// ===============================================================
// Cloudflare Worker — Proxy Bruit Aéro (EBLG / EBCI)
//
// Contrat avec le front (js/*.js) :
//   /api/adsb?airport=ALL|EBLG|EBCI
//       -> { airport, source, aircraft: [{ hex, callsign, registration, type,
//            lat, lon, alt_ft, alt_m, gs (kt), speed_ms, track, vrate_fpm, on_ground }] }
//   /api/meteo?apt=EBLG
//       -> { apt, source, metar, raw, qnh,
//            meteo: { main: { temp }, wind: { speed (m/s), deg, gust (m/s) } } }
//   /api/taf?apt=EBLG            -> texte brut
//   /api/weather?lat=..&lon=..   -> { lat, lon, meteo: { main: { temp }, wind: { speed (m/s), deg } } }
//   /api/fids-adsb?airport=EBLG
//       -> { airport, source, arrivals: [...], departures: [...] }
//          (ligne FIDS : { flight, city, time, status, hex, distNm, altFt })
//
// Toutes les vitesses de vent "meteo.wind.speed" sont en m/s.
// ===============================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

const UA = "BruitAeroProxy/1.0";
const KT_TO_MS = 0.514444;
const FT_TO_M = 0.3048;
const NM_TO_M = 1852;

const AIRPORTS = {
  EBCI: { lat: 50.4592, lon: 4.4538 },
  EBLG: { lat: 50.6374, lon: 5.4432 },
};

// Centre de la vue "Tous" et rayons de requête (NM)
const CENTER_ALL = { lat: 50.55, lon: 4.95 };
const TRAFFIC_RADIUS_NM = 110; // couvre 80 NM autour de chacun des deux aéroports
const RADAR_ALL_RADIUS_NM = 70;
const RADAR_AIRPORT_RADIUS_NM = 40;
const FIDS_RADIUS_NM = 80;

// ===============================================================
// Utilitaires
// ===============================================================
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
const num = (v, fallback = 0) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function bearing(lat1, lon1, lat2, lon2) {
  const p1 = rad(lat1);
  const p2 = rad(lat2);
  const dl = rad(lon2 - lon1);
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

function angleDiff(a, b) {
  return Math.abs(((a - b + 540) % 360) - 180);
}

async function fetchT(url, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      headers: { "User-Agent": UA, ...(options.headers || {}) },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders },
  });
}

function textResponse(text, status = 200) {
  return new Response(text, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", ...corsHeaders },
  });
}

/**
 * Cache edge (Cache API de Cloudflare) pour les appels amont : évite de saturer
 * les API gratuites quand plusieurs clients interrogent le worker en même temps.
 * Sans effet hors Cloudflare (tests Node). Seules les valeurs non nulles sont mises en cache.
 */
async function cachedJson(keyUrl, ttlSeconds, ctx, produce) {
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const key = new Request(keyUrl);

  if (cache) {
    const hit = await cache.match(key);
    if (hit) return hit.json();
  }

  const value = await produce();

  if (cache && value != null) {
    const res = new Response(JSON.stringify(value), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${ttlSeconds}`,
      },
    });
    const put = cache.put(key, res);
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(put);
    else await put;
  }
  return value;
}

// ===============================================================
// ADS-B : normalisation + sources en cascade
// ===============================================================

/** Format readsb / airplanes.live / adsb.lol (clé "ac"). */
function normalizeReadsb(a) {
  if (!a || typeof a.lat !== "number" || typeof a.lon !== "number") return null;
  const hex = String(a.hex || "").toLowerCase();
  if (!hex) return null;

  const onGround = a.alt_baro === "ground";
  const altFt = onGround ? 0 : num(a.alt_baro, num(a.alt_geom, 0));
  const gs = num(a.gs, 0);

  return {
    hex,
    callsign: String(a.flight || "").trim() || String(a.r || "").trim() || "N/C",
    registration: a.r || "N/C",
    type: a.t || "N/C",
    lat: a.lat,
    lon: a.lon,
    alt_ft: altFt,
    alt_m: altFt * FT_TO_M,
    gs,
    speed_ms: gs * KT_TO_MS,
    track: num(a.track, num(a.true_heading, 0)),
    vrate_fpm: num(a.baro_rate, num(a.geom_rate, 0)),
    on_ground: onGround,
  };
}

/** Vecteur d'état OpenSky : altitude en mètres, vitesse en m/s, taux vertical en m/s. */
function normalizeOpenSky(s) {
  if (!Array.isArray(s)) return null;
  const [icao24, callsign, , , , lon, lat, baroAlt, onGround, velocity, track, vrate, , geoAlt] = s;
  if (typeof lat !== "number" || typeof lon !== "number" || !icao24) return null;

  const altM = onGround ? 0 : num(baroAlt, num(geoAlt, 0));
  const speedMs = num(velocity, 0);

  return {
    hex: String(icao24).toLowerCase(),
    callsign: String(callsign || "").trim() || "N/C",
    registration: "N/C",
    type: "N/C",
    lat,
    lon,
    alt_ft: altM / FT_TO_M,
    alt_m: altM,
    gs: speedMs / KT_TO_MS,
    speed_ms: speedMs,
    track: num(track, 0),
    vrate_fpm: (num(vrate, 0) / FT_TO_M) * 60,
    on_ground: onGround === true,
  };
}

async function readsbSource(url) {
  const res = await fetchT(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const list = j.ac ?? j.aircraft;
  if (!Array.isArray(list)) throw new Error("format inattendu");
  return list.map(normalizeReadsb).filter(Boolean);
}

async function openSkySource(c) {
  const dLat = c.radiusNm / 60;
  const dLon = dLat / Math.cos(rad(c.lat));
  const url =
    `https://opensky-network.org/api/states/all` +
    `?lamin=${(c.lat - dLat).toFixed(3)}&lamax=${(c.lat + dLat).toFixed(3)}` +
    `&lomin=${(c.lon - dLon).toFixed(3)}&lomax=${(c.lon + dLon).toFixed(3)}`;
  const res = await fetchT(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (!Array.isArray(j.states)) throw new Error("format inattendu");
  return j.states.map(normalizeOpenSky).filter(Boolean);
}

const TRAFFIC_SOURCES = [
  {
    name: "airplanes.live",
    run: (c) => readsbSource(`https://api.airplanes.live/v2/point/${c.lat}/${c.lon}/${c.radiusNm}`),
  },
  {
    name: "adsb.lol",
    run: (c) => readsbSource(`https://api.adsb.lol/v2/point/${c.lat}/${c.lon}/${c.radiusNm}`),
  },
  { name: "opensky", run: openSkySource },
];

/** Trafic autour du centre belge, une seule requête amont partagée (cache 5 s). */
async function getTraffic(ctx) {
  const center = { ...CENTER_ALL, radiusNm: TRAFFIC_RADIUS_NM };

  const result = await cachedJson("https://cache.internal/traffic", 5, ctx, async () => {
    for (const src of TRAFFIC_SOURCES) {
      try {
        const aircraft = await src.run(center);
        return { source: src.name, aircraft };
      } catch (_) {
        // source indisponible -> suivante
      }
    }
    return null; // rien en cache en cas d'échec total
  });

  return result || { source: "none", aircraft: [] };
}

function withinNm(a, lat, lon, nm) {
  return haversineM(a.lat, a.lon, lat, lon) <= nm * NM_TO_M;
}

// ===============================================================
// FIDS : classification arrivées / départs
// ===============================================================
function timeStr(date) {
  return date.toLocaleTimeString("fr-BE", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Brussels",
  });
}

/**
 * Renvoie { role: "arr" | "dep", status } ou null si l'avion n'est ni en
 * arrivée ni au départ de l'aéroport (survol, transit...).
 *   - "inbound"  : le cap pointe vers l'aéroport (écart < 60°)
 *   - "outbound" : le cap s'en éloigne (écart > 120°)
 */
function classify(a, apt) {
  const distNm = haversineM(a.lat, a.lon, apt.lat, apt.lon) / NM_TO_M;
  const toApt = angleDiff(a.track, bearing(a.lat, a.lon, apt.lat, apt.lon));
  const inbound = toApt < 60;
  const outbound = toApt > 120;
  const alt = a.alt_ft;
  const gs = a.gs;
  const vr = a.vrate_fpm;

  if (a.on_ground || (alt < 100 && gs < 60)) {
    return distNm <= 3 ? { role: "dep", status: "Au sol", distNm } : null;
  }
  if (inbound && distNm <= 25 && alt < 6000 && gs > 80 && vr <= 500) {
    return { role: "arr", status: "En approche", distNm };
  }
  if (inbound && distNm > 25 && distNm <= 70 && alt >= 3000 && alt <= 25000 && vr <= -500) {
    return { role: "arr", status: "Arrivée prévue", distNm };
  }
  if (outbound && distNm <= 20 && alt < 12000 && gs > 100 && vr >= 500) {
    return { role: "dep", status: "En montée", distNm };
  }
  if (outbound && distNm <= 15 && alt < 4000 && gs > 100 && vr > -300 && vr < 500) {
    return { role: "dep", status: "Départ probable", distNm };
  }
  return null;
}

function buildFids(aircraft, apt) {
  const arrivals = [];
  const departures = [];
  const now = new Date();

  for (const a of aircraft) {
    if (!withinNm(a, apt.lat, apt.lon, FIDS_RADIUS_NM)) continue;

    const c = classify(a, apt);
    if (!c) continue;

    // Arrivées : heure d'arrivée estimée. Départs : heure d'observation.
    const when =
      c.role === "arr" && a.gs > 30
        ? new Date(now.getTime() + (c.distNm / a.gs) * 3600 * 1000)
        : now;

    const row = {
      flight: a.callsign,
      city: a.type, // pas de plan de vol en ADS-B : on affiche le type d'avion
      time: timeStr(when),
      status: c.status,
      hex: a.hex,
      distNm: c.distNm.toFixed(1),
      altFt: Math.round(a.alt_ft),
    };
    (c.role === "arr" ? arrivals : departures).push(row);
  }

  const byDist = (x, y) => parseFloat(x.distNm) - parseFloat(y.distNm);
  arrivals.sort(byDist);
  departures.sort(byDist);
  return { arrivals, departures };
}

// ===============================================================
// MÉTÉO : METAR (aviationweather.gov puis VATSIM) + Open-Meteo
// ===============================================================
function parseRawMetar(raw) {
  if (!raw) return null;

  const temp = raw.match(/\s(M?\d{2})\/(M?\d{2}|\/\/)(?=\s|$)/);
  const wind = raw.match(/\b(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?KT\b/);
  const qnh = raw.match(/\bQ(\d{4})\b/);

  return {
    temp: temp ? parseInt(temp[1].replace("M", "-"), 10) : null,
    wdir: wind && wind[1] !== "VRB" ? parseInt(wind[1], 10) : null,
    wspd: wind ? parseInt(wind[2], 10) : null,
    wgst: wind && wind[3] ? parseInt(wind[3], 10) : null,
    qnh: qnh ? parseInt(qnh[1], 10) : null,
  };
}

function meteoFromMetar(p) {
  if (!p || p.temp == null || p.wdir == null || p.wspd == null) return null;
  return {
    main: { temp: p.temp },
    wind: {
      speed: p.wspd * KT_TO_MS,
      deg: p.wdir,
      gust: p.wgst != null ? p.wgst * KT_TO_MS : null,
    },
  };
}

async function fetchMetarRaw(icao, ctx) {
  return cachedJson(`https://cache.internal/metar/${icao}`, 60, ctx, async () => {
    try {
      const res = await fetchT(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json`);
      if (res.ok) {
        const arr = await res.json();
        const raw = Array.isArray(arr) ? arr[0]?.rawOb : null;
        if (raw) return { raw, source: "aviationweather.gov" };
      }
    } catch (_) {}

    try {
      const res = await fetchT(`https://metar.vatsim.net/${icao}`);
      if (res.ok) {
        const raw = (await res.text()).trim();
        if (raw) return { raw, source: "vatsim" };
      }
    } catch (_) {}

    return null;
  });
}

async function fetchOpenMeteo(lat, lon, ctx) {
  const key = `https://cache.internal/openmeteo/${lat.toFixed(2)}/${lon.toFixed(2)}`;
  return cachedJson(key, 300, ctx, async () => {
    try {
      const url =
        `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
        `&current_weather=true&wind_speed_unit=ms`;
      const res = await fetchT(url);
      if (!res.ok) return null;
      const cw = (await res.json()).current_weather;
      if (!cw) return null;
      return {
        main: { temp: cw.temperature },
        wind: { speed: cw.windspeed, deg: cw.winddirection }, // m/s
      };
    } catch (_) {
      return null;
    }
  });
}

// ===============================================================
// Routes
// ===============================================================
function parseAirport(value, fallback = "EBLG") {
  const code = (value || fallback).toUpperCase();
  return AIRPORTS[code] ? code : null;
}

async function handleAdsb(url, ctx) {
  const requested = (url.searchParams.get("airport") || "ALL").toUpperCase();
  if (requested !== "ALL" && !AIRPORTS[requested]) {
    return jsonResponse({ error: `Aéroport inconnu : ${requested}` }, 400);
  }

  const { source, aircraft } = await getTraffic(ctx);
  const ref = requested === "ALL" ? CENTER_ALL : AIRPORTS[requested];
  const radius = requested === "ALL" ? RADAR_ALL_RADIUS_NM : RADAR_AIRPORT_RADIUS_NM;

  return jsonResponse({
    airport: requested,
    source,
    aircraft: aircraft.filter((a) => withinNm(a, ref.lat, ref.lon, radius)),
  });
}

async function handleMeteo(url, ctx) {
  const apt = parseAirport(url.searchParams.get("apt"));
  if (!apt) return jsonResponse({ error: "Aéroport inconnu" }, 400);

  const found = await fetchMetarRaw(apt, ctx);
  const raw = found?.raw ?? null;
  const parsed = parseRawMetar(raw);

  let meteo = meteoFromMetar(parsed);
  let source = found?.source ?? null;

  if (!meteo) {
    meteo = await fetchOpenMeteo(AIRPORTS[apt].lat, AIRPORTS[apt].lon, ctx);
    if (meteo) source = source ? `${source}+open-meteo` : "open-meteo";
  }

  return jsonResponse({
    apt,
    source,
    metar: raw,
    raw: raw || "",
    qnh: parsed?.qnh ?? null,
    meteo,
  });
}

async function handleTaf(url, ctx) {
  const apt = parseAirport(url.searchParams.get("apt"));
  if (!apt) return textResponse("Aéroport inconnu", 400);

  const result = await cachedJson(`https://cache.internal/taf/${apt}`, 600, ctx, async () => {
    try {
      const res = await fetchT(`https://aviationweather.gov/api/data/taf?ids=${apt}&format=raw`);
      if (!res.ok) return null;
      const text = (await res.text()).trim();
      return text ? { text } : null;
    } catch (_) {
      return null;
    }
  });

  return textResponse(result?.text || "TAF non disponible");
}

async function handleWeather(url, ctx) {
  const lat = parseFloat(url.searchParams.get("lat"));
  const lon = parseFloat(url.searchParams.get("lon"));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return jsonResponse({ error: "Latitude ou longitude invalide" }, 400);
  }

  const meteo = await fetchOpenMeteo(lat, lon, ctx);
  return jsonResponse({ lat, lon, meteo });
}

async function handleFids(url, ctx) {
  const code = parseAirport(url.searchParams.get("airport") || url.searchParams.get("apt"));
  if (!code) return jsonResponse({ error: "Aéroport inconnu", arrivals: [], departures: [] }, 400);

  const { source, aircraft } = await getTraffic(ctx);
  return jsonResponse({ airport: code, source, ...buildFids(aircraft, AIRPORTS[code]) });
}

// ===============================================================
// Point d'entrée
// ===============================================================
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "Méthode non autorisée" }, 405);
    }

    const url = new URL(request.url);

    try {
      switch (url.pathname) {
        case "/api/adsb":
          return await handleAdsb(url, ctx);
        case "/api/meteo":
          return await handleMeteo(url, ctx);
        case "/api/taf":
          return await handleTaf(url, ctx);
        case "/api/weather":
          return await handleWeather(url, ctx);
        case "/api/fids-adsb":
          return await handleFids(url, ctx);
        default:
          return jsonResponse({ error: `Route '${url.pathname}' non trouvée.` }, 404);
      }
    } catch (err) {
      return jsonResponse({ error: err.message }, 500);
    }
  },
};
