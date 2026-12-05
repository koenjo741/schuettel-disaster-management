/**
 * fetchData.js – Disaster Management Data Fetcher
 * Fetches weather data from GeoSphere Austria API and evaluates alert levels
 * for Schüttelstraße 79 & 81, Vienna (Lat: 48.2092, Lon: 16.4050)
 *
 * Exports `fetchAlertData()` for use by Netlify Functions.
 * Also runs as a CLI script (writes JSON to disk) when executed directly.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';

// ── Configuration ────────────────────────────────────────────────────────────
const LOCATION = { lat: 48.2092, lon: 16.4050 };
const OUTPUT_PATH = join('public', 'alert_status.json');

// ── Helper: Source permanently unreachable ───────────────────────────────────
/**
 * Signals that a data source is reachable but deliberately refuses access
 * (e.g. endpoint removed, captcha or WAF in front of it). Such failures are
 * not retried and are surfaced as `unavailable` on the hazard instead of as a
 * generic fetch error.
 */
class SourceUnavailableError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SourceUnavailableError';
    }
}

// ── Helper: Retry logic ──────────────────────────────────────────────────────
async function withRetry(fn, retries = 3, delay = 2000) {
    for (let i = 0; i < retries; i++) {
        try {
            return await fn();
        } catch (err) {
            if (err instanceof SourceUnavailableError || i === retries - 1) throw err;
            console.warn(`Retry ${i + 1}/${retries} failed: ${err.message}. Waiting ${delay}ms...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
}

/**
 * Scrapes AT-Alert data from the Next.js HTML response if the JSON API is unavailable.
 * This extracts the 'initialAlerts' data from the self.__next_f.push scripts.
 */
function scrapeATAlertHTML(html) {
    const scripts = [];
    const regex = /self\.__next_f\.push\(\[1,"(.+?)"\]\)/g;
    let match;
    while ((match = regex.exec(html)) !== null) {
        scripts.push(match[1]);
    }
    if (scripts.length === 0) return null;

    const fullData = scripts.join('').replace(/\\"/g, '"').replace(/\\n/g, '\n');
    const marker = '"initialAlerts":';
    const startIdx = fullData.indexOf(marker);
    if (startIdx === -1) return null;

    let braceCount = 0;
    let endIdx = -1;
    for (let i = startIdx + marker.length; i < fullData.length; i++) {
        if (fullData[i] === '{') braceCount++;
        else if (fullData[i] === '}') {
            braceCount--;
            if (braceCount === 0) {
                endIdx = i + 1;
                break;
            }
        }
    }
    if (endIdx === -1) return null;

    try {
        const jsonData = JSON.parse(fullData.substring(startIdx + marker.length, endIdx));
        return jsonData.data || [];
    } catch (e) {
        console.warn('AT-Alert Scraper: Failed to parse data snippet:', e.message);
        return null;
    }
}

async function fetchJSON(url, options = {}, sourceName = 'API') {
    const res = await fetch(url, options);
    if (!res.ok) throw new Error(`${sourceName} error: ${res.status}`);
    const contentType = res.headers.get('content-type');
    if (!contentType || !contentType.includes('application/json')) {
        throw new Error(`${sourceName}: Expected JSON but received ${contentType || 'unknown content'}`);
    }
    return res.json();
}

// GeoSphere Austria – INCA analysis (hourly, 1 km grid, near-realtime)
const buildGeoSphereUrl = (offsetHours = 1, windowHours = 3) => {
    const now = new Date();
    const start = new Date(now - (offsetHours + windowHours) * 60 * 60 * 1000);
    const end = new Date(now - offsetHours * 60 * 60 * 1000);
    const fmt = (d) => d.toISOString().slice(0, 19);

    const qs = new URLSearchParams({ start: fmt(start), end: fmt(end), lat_lon: `${LOCATION.lat},${LOCATION.lon}` });
    for (const p of ['T2M', 'RR', 'UU', 'VV', 'RH2M', 'P0']) qs.append('parameters', p);

    return `https://dataset.api.hub.geosphere.at/v1/timeseries/historical/inca-v1-1h-1km?${qs}`;
};

// ── Alert Thresholds ─────────────────────────────────────────────────────────
const THRESHOLDS = {
    heat: { yellow: 30, red: 35 },
    uv: { yellow: 6, red: 8 },
    wind: { yellow: 60, red: 80 },
    rain: { yellow: 15, red: 25 },
    flood: { yellow: 380, red: 432 },
    radiation: { yellow: 200, red: 300 },
    airQuality: { yellow: 51, red: 101 },   // PM10 µg/m³ or IQAir AQI (US AQI: 51-100 Mod, >100 Unhealthy)
    airQualityIndex: { yellow: 3, red: 5 }, // Wiener Luftgüteindex (1-6)
    earthquake: { yellow: 3.0, red: 4.5 }, // Magnitude (Richter)
    fire: { yellow: 3, red: 4 },           // WBI Index (1-5)
    space: { yellow: 5, red: 7 },          // Kp-Index (0-9)
    power: { yellow: 2, red: 2 },          // Kept for display only; level is set district-aware (see powerLevel computation)
    gas: { yellow: 2, red: 2 },            // Status level (1: OK, 2: Outage)
    snow: { yellow: 0.03, red: 0.10 },     // Snow depth in meters
};

const alertLevel = (value, { yellow, red }) =>
    value >= red ? 'red' : value >= yellow ? 'yellow' : 'green';

// ── Flood: danubealert.com HTML scraper ──────────────────────────────────────
async function fetchFloodData() {
    return withRetry(async () => {
        const res = await fetch('https://danubealert.com/at/history/schwedenbruecke', {
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' },
        });
        if (!res.ok) throw new Error(`danubealert.com error: ${res.status}`);
        const html = await res.text();

        const pegelMatch =
            html.match(/<data[^>]*class="da-hero-numar"[^>]*>(\d+)<\/data>/) ||
            html.match(/liegt der Pegel Schwedenbrücke bei (\d+)\s*cm/) ||
            html.match(/letzte verfügbare Messung ist (\d+)\s*cm/) ||
            html.match(/erreichte der Pegel (\d+)\s*cm/);

        if (!pegelMatch) throw new Error('danubealert.com: Pegel value not found in HTML');

        const pegelCm = parseInt(pegelMatch[1], 10);
        const ldcMatch =
            html.match(/Niedrigwasserschwelle[^()]*\((\d+)\s*cm\)/) ||
            html.match(/minimal akzeptabler Pegel \((\d+)\s*cm\)/);
        const hdcMatch =
            html.match(/Hochwasserschwelle[^()]*\((\d+)\s*cm\)/) ||
            html.match(/maximal akzeptabler Pegel \((\d+)\s*cm\)/);

        let history = [];
        const rscSeriesMatch = html.match(/[01]{30,}\|(\d+(?:,\d+)+)/);
        if (rscSeriesMatch) {
            history = rscSeriesMatch[1]
                .split(',')
                .map(v => parseInt(v.trim(), 10))
                .filter(v => !isNaN(v))
                .slice(-8);
        } else {
            const legacyHistoryMatch = html.match(/label:\s*chartTranslations\.waterLevel,\s*data:\s*\[([\s\d,.]*)\]/i);
            if (legacyHistoryMatch) {
                history = legacyHistoryMatch[1]
                    .split(',')
                    .map(v => parseInt(v.trim(), 10))
                    .filter(v => !isNaN(v))
                    .reverse()
                    .slice(-8);
            }
        }

        let trend = null;
        const legacyTrendMatch = html.match(/Trend des Wasserpegels in den letzten 7 Tagen:\s*([^\s<]+)/);
        if (legacyTrendMatch) {
            trend = legacyTrendMatch[1].trim();
        } else if (history.length >= 2) {
            const diff = pegelCm - history[0];
            trend = diff > 1 ? 'Erhöhung' : diff < -1 ? 'Verringerung' : 'Gleichbleibend';
        }

        return {
            pegelCm,
            ldc: ldcMatch ? parseInt(ldcMatch[1], 10) : 288,
            hdc: hdcMatch ? parseInt(hdcMatch[1], 10) : 432,
            trend,
            history,
            source: 'danubealert.com (Schwedenbrücke / eHYD #207233)',
        };
    });
}

// ── Radiation: EURDEP/REMAP API scraper ──────────────────────────────
async function fetchRadiationData() {
    return withRetry(async () => {
        const pad = (n) => n.toString().padStart(2, '0');
        const fmt = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00`;

        const now = new Date();
        const start = fmt(new Date(now.getTime() - 24 * 3600 * 1000));
        const start7d = fmt(new Date(now.getTime() - 7 * 24 * 3600 * 1000));
        const end = fmt(now);

        const pageUrl = `https://remap.jrc.ec.europa.eu/TimeSeriesStandAlone.aspx?stationCode=AT2009&latitude=48.2&longitude=16.41&startDate=${start7d}&endDate=${end}`;

        // 1. Standalone-Seite abrufen, um Session-Parameter und dynamische Auth-Keys zu extrahieren
        const pageRes = await fetch(pageUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            }
        });

        if (!pageRes.ok) {
            throw new SourceUnavailableError(`EURDEP/REMAP TimeSeriesStandAlone nicht erreichbar (HTTP ${pageRes.status})`);
        }

        const html = await pageRes.text();
        const adrMatch = html.match(/adr\s*=\s*"([^"]+)"/);
        const keyMatches = [...html.matchAll(/__key2\s*=\s*"([^"]+)"/g)];
        const adr = adrMatch ? adrMatch[1] : null;
        const key2 = keyMatches.length ? keyMatches[keyMatches.length - 1][1] : null;

        if (!adr || !key2) {
            throw new SourceUnavailableError('EURDEP/REMAP: Authentifizierungsdaten in TimeSeriesStandAlone.aspx nicht gefunden');
        }

        const mpu = `${adr}_time_series_standalone_legacy`;

        // 2. Token über /mapSvc/api/auth/login anfordern
        const loginRes = await fetch('https://remap.jrc.ec.europa.eu/mapSvc/api/auth/login', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
            },
            body: JSON.stringify({ username: mpu, password: key2 })
        });

        if (!loginRes.ok) {
            throw new SourceUnavailableError(`EURDEP/REMAP API Login fehlgeschlagen (HTTP ${loginRes.status})`);
        }

        const loginData = await loginRes.json();
        const token = loginData?.token;
        if (!token) {
            throw new SourceUnavailableError('EURDEP/REMAP: Kein Bearer Token erhalten');
        }

        // 3. 24h-Messreihe von /mapSvc/api/timeseries/v1/ abrufen
        const dataUrl = `https://remap.jrc.ec.europa.eu/mapSvc/api/timeseries/v1/stations/timeseries/${start}/${end}?codes=AT2009`;
        const dataRes = await fetch(dataUrl, {
            headers: {
                'Authorization': `Bearer ${token}`,
                'stamp': '1000',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
            }
        });

        if (!dataRes.ok) {
            throw new Error(`REMAP API error: ${dataRes.status}`);
        }

        const data = await dataRes.json();
        if (!Array.isArray(data) || data.length === 0) {
            throw new Error('REMAP API: No data found for AT2009');
        }

        const latest = data[data.length - 1];

        // The REMAP API obfuscates data by multiplying by (1001-stamp).
        // We set stamp=1000 in headers, so (1001-1000) = 1, giving us the raw nSv/h.
        const nsvH = Math.round(latest.value);

        const validValues = data
            .map(item => Math.round(item.value))
            .filter(v => v !== null && !isNaN(v));

        return {
            nsvH: nsvH,
            history: validValues,
            station: 'AT2009 Wien - Atomreaktor',
            measuredAt: latest.date ? new Date(latest.date).toLocaleTimeString('de-AT', { hour: '2-digit', minute: '2-digit' }) : null,
            source: 'EURDEP/REMAP',
            sourceUrl: pageUrl
        };
    });
}

/**
 * Monitors radiation values within 500km radius of Vienna.
 * Uses BfS ODL (Germany) and multiple Austrian border stations.
 */
async function fetchRemoteRadiationData() {
    const VIENNA = { lat: 48.2092, lon: 16.4050 };
    const RADIUS_KM = 500;
    const THRESHOLD = 300;

    const haversine = (lat1, lon1, lat2, lon2) => {
        const R = 6371;
        const dLat = (lat2 - lat1) * Math.PI / 180;
        const dLon = (lon2 - lon1) * Math.PI / 180;
        const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
        return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };

    let maxVal = 0;
    let nearestHigh = null;

    // 1. Check BfS (Germany)
    try {
        const bfsUrl = 'https://www.imis.bfs.de/ogc/opendata/ows?service=WFS&version=1.1.0&request=GetFeature&typeName=opendata:odlinfo_odl_1h_latest&outputFormat=application/json';
        const res = await fetch(bfsUrl);
        if (res.ok) {
            const data = await res.json();
            for (const f of (data.features || [])) {
                const [lon, lat] = f.geometry.coordinates;
                const val = f.properties.value * 1000; // Convert µSv/h to nSv/h
                const dist = haversine(VIENNA.lat, VIENNA.lon, lat, lon);
                if (dist <= RADIUS_KM) {
                    if (val > maxVal) maxVal = val;
                    if (val > THRESHOLD && (!nearestHigh || dist < nearestHigh.dist)) {
                        nearestHigh = { name: f.properties.name, value: val, dist, source: 'BfS (DE)' };
                    }
                }
            }
        }
    } catch (err) {
        console.warn('Remote Radiation (BfS) check failed:', err.message);
    }

    // 2. Check key Austrian border stations (Gateways for CZ/SK/HU)
    const borderStations = [
        { id: 'AT3024', name: 'Hardegg (CZ-Grenze)' },
        { id: 'AT3011', name: 'Drosendorf (CZ-Grenze)' },
        { id: 'AT3114', name: 'Marchegg (SK-Grenze)' },
        { id: 'AT1007', name: 'Kittsee (SK/HU-Grenze)' },
        { id: 'AT4102', name: 'Schärding (DE-Grenze)' }
    ];

    for (const st of borderStations) {
        try {
            const res = await fetch(`https://mb.strahlenschutz.gv.at/station/${st.id}`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            if (res.ok) {
                const html = await res.text();
                const match = html.match(new RegExp(`${st.id}[\\s\\S]{0,300}?<td>(\\d+)<\\/td>`));
                if (match) {
                    const val = parseInt(match[1], 10);
                    if (val > maxVal) maxVal = val;
                    if (val > THRESHOLD) {
                        // Distances are rough estimates for these specific border points
                        const dist = st.id === 'AT1007' ? 50 : 80;
                        if (!nearestHigh || dist < nearestHigh.dist) {
                            nearestHigh = { name: st.name, value: val, dist, source: 'Strahlenschutz (AT-Border)' };
                        }
                    }
                }
            }
        } catch (err) {
            console.warn(`Remote Radiation (${st.id}) check failed:`, err.message);
        }
    }

    return {
        maxNearbyValue: maxVal,
        nearestHighStation: nearestHigh
    };
}

// ── Air Quality: Wien.gv.at Luftgütebericht scraper ─────────────────────────
// ── Air Quality: IQAir + Wien.gv.at fallback ─────────────────────────
async function fetchOpenMeteoAQI() {
    return withRetry(async () => {
        const url = 'https://air-quality-api.open-meteo.com/v1/air-quality?latitude=48.2092&longitude=16.4050&current=european_aqi,us_aqi,pm10,pm2_5';
        const data = await fetchJSON(url, {}, 'Open-Meteo Air Quality');

        const aqi = data.current?.us_aqi ?? null;
        if (aqi === null) throw new Error('Open-Meteo: US AQI not found');

        let description = 'Moderate';
        if (aqi <= 50) description = 'Gut';
        else if (aqi <= 100) description = 'Moderat';
        else if (aqi <= 150) description = 'Ungesund für empfindliche Gruppen';
        else if (aqi <= 200) description = 'Ungesund';
        else if (aqi <= 300) description = 'Sehr ungesund';
        else description = 'Gefährlich';

        return {
            aqi,
            mainPollutant: 'PM2.5/PM10',
            description,
            pm10_om: data.current?.pm10,
            pm25_om: data.current?.pm2_5,
            source: 'Open-Meteo (US AQI)',
            sourceUrl: 'https://open-meteo.com/'
        };
    });
}

async function fetchAirQualityData() {
    let aqiApi = null;
    try {
        aqiApi = await fetchOpenMeteoAQI();
    } catch (err) {
        console.warn(`Open-Meteo fetch failed: ${err.message}`);
    }

    const wienData = await withRetry(async () => {
        const res = await fetch('https://www.wien.gv.at/ma22-lgb/tb/tb-aktuell.htm', {
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' },
        });
        if (!res.ok) throw new Error(`Wien Luftgütebericht error: ${res.status}`);
        const html = await res.text();

        const maxMatch = html.match(/WIEN\s*-\s*MAXIMUM\s*\|([^\n]+)/);
        if (!maxMatch) throw new Error('Wien Luftgütebericht: WIEN-MAXIMUM row not found');

        const maxParts = maxMatch[1].split('|').map(s => s.trim());
        const pm10 = parseFloat(maxParts[3]) || null;
        const pm25 = parseFloat(maxParts[4]) || null;

        const overallIdxMatch = html.match(/Die aktuelle Belastung heute um \d+ Uhr:\s*Index\s*(\d)/i);
        let luftIndex = null;
        if (overallIdxMatch) {
            luftIndex = parseInt(overallIdxMatch[1], 10);
        } else {
            const idxMatch = html.match(/WIEN\s*-\s*INDEX\s*\|([^\n]+)/);
            if (idxMatch) {
                const digits = idxMatch[1].match(/\d/g);
                if (digits) {
                    luftIndex = Math.max(...digits.map(d => parseInt(d, 10)));
                }
            }
        }

        return { pm10, pm25, luftIndex, source: 'Wien.gv.at Luftgütebericht (MA 22)' };
    }).catch(err => {
        console.warn(`Wien.gv.at fetch failed: ${err.message}`);
        return null;
    });

    if (!aqiApi && !wienData) throw new Error('All Air Quality sources failed');

    // Use Open-Meteo AQI if available, otherwise fallback to PM10
    const value = aqiApi ? aqiApi.aqi : (wienData?.pm10 || 0);

    return {
        value,
        pm10: wienData?.pm10 || aqiApi?.pm10_om,
        pm25: wienData?.pm25 || aqiApi?.pm25_om,
        luftIndex: wienData?.luftIndex,
        aqi: aqiApi?.aqi,
        mainPollutant: aqiApi?.mainPollutant,
        description: aqiApi?.description,
        source: aqiApi ? aqiApi.source : wienData?.source,
        sourceUrl: null,
        extraLinks: [
            { name: 'Wien.gv.at (MA 22)', url: 'https://www.wien.gv.at/ma22-lgb/tb/tb-aktuell.htm' },
            { name: 'AQICN (Taborstraße/Glockengasse)', url: 'https://aqicn.org/city/austria/ecke-taborstrasse-glockengasse/' },
            { name: 'IQAir (AQI Echtzeit)', url: 'https://www.iqair.com/de/austria/vienna/vienna' }
        ]
    };
}

// ── Earthquake: GeoSphere Austria FDSN + EMSC + USGS fallback ────────────────
const haversineKm = (lat1, lon1, lat2, lon2) => {
    const R = 6371;
    const toRad = (v) => (v * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

function parseQuakeText(text) {
    return text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && l.includes('|'))
        .map((line) => {
            const cols = line.split('|').map((c) => c.trim());
            if (cols.length < 11) return null;
            // FDSN text format: EventID|Time|Lat|Lon|Depth|...|Magnitude|...
            const lat = parseFloat(cols[2]);
            const lon = parseFloat(cols[3]);
            const magnitude = parseFloat(cols[10]);
            if (!cols[0] || !Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(magnitude)) {
                return null;
            }
            const depth = parseFloat(cols[4]);
            return {
                id: cols[0],
                time: cols[1] || null,
                lat,
                lon,
                depthKm: Number.isFinite(depth) ? depth : null,
                magnitude,
                distanceKm: Math.round(haversineKm(LOCATION.lat, LOCATION.lon, lat, lon)),
            };
        })
        .filter(Boolean);
}

async function fetchEarthquakeData() {
    const now = new Date();
    const yesterday = new Date(now - 24 * 60 * 60 * 1000);
    const fmt = (d) => d.toISOString().slice(0, 19);

    const bbox = 'minlat=47.2&maxlat=49.2&minlon=14.9&maxlon=18.1';
    const fdsnParams = `${bbox}&minmag=0.5&starttime=${fmt(yesterday)}&endtime=${fmt(now)}&format=text&orderby=magnitude`;
    const usgsParams = `minlatitude=47.2&maxlatitude=49.2&minlongitude=14.9&maxlongitude=18.1&minmagnitude=0.5&starttime=${fmt(yesterday)}&endtime=${fmt(now)}&format=text&orderby=magnitude`;

    const sources = [
        { name: 'GeoSphere Austria', url: `https://geoweb.geosphere.at/fdsnws/event/1/query?${fdsnParams}` },
        { name: 'EMSC', url: `https://www.seismicportal.eu/fdsnws/event/1/query?${fdsnParams}` },
        { name: 'USGS', url: `https://earthquake.usgs.gov/fdsnws/event/1/query?${usgsParams}` },
    ];

    for (const { name, url } of sources) {
        try {
            const res = await withRetry(async () => {
                const r = await fetch(url, {
                    headers: { Accept: 'text/plain' },
                    signal: AbortSignal.timeout(8000),
                });
                if (r.status === 204 || r.status === 404) return null; // no events found
                if (!r.ok) throw new Error(`${name} error: ${r.status}`);
                return r;
            }, 2, 1000);

            if (!res) {
                // No seismic events – that's good news
                return { magnitude: 0, distanceKm: null, depthKm: null, time: null, source: `${name} (keine Ereignisse)` };
            }

            const text = await res.text();
            // GeoSphere FDSN sometimes returns HTTP 200 with a CGI-style "FDSN webservice error <code>" body
            const fdsnErrMatch = text.match(/FDSN webservice error\s+(\d+)/i);
            if (fdsnErrMatch) {
                const code = parseInt(fdsnErrMatch[1], 10);
                if (code === 204 || code === 404) {
                    return { magnitude: 0, distanceKm: null, depthKm: null, time: null, source: `${name} (keine Ereignisse)` };
                }
                throw new Error(`${name} FDSN error: ${code}`);
            }

            const quakes = parseQuakeText(text);

            if (!quakes.length) {
                return { magnitude: 0, distanceKm: null, depthKm: null, time: null, source: `${name} (keine Ereignisse)` };
            }

            // Strongest quake first (already sorted by API, but ensure)
            quakes.sort((a, b) => b.magnitude - a.magnitude);
            const strongest = quakes[0];

            return {
                magnitude: strongest.magnitude,
                distanceKm: strongest.distanceKm,
                depthKm: strongest.depthKm,
                time: strongest.time,
                eventCount: quakes.length,
                source: `${name} FDSN`,
            };
        } catch (err) {
            console.warn(`Earthquake ${name}: ${err.message}. Trying next source...`);
        }
    }
    throw new Error('All earthquake data sources failed');
}

// ── AT-Alert: Official Austrian Cell Broadcast warnings ──────────────────────
function pointInPolygon(lat, lon, polygon) {
    // Ray-casting algorithm
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [yi, xi] = polygon[i];
        const [yj, xj] = polygon[j];
        if ((yi > lon) !== (yj > lon) && lat < ((xj - xi) * (lon - yi)) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

const AT_ALERT_LEVEL_MAP = {
    Extreme: 'red',
    Severe: 'red',
    Moderate: 'yellow',
    Minor: 'yellow',
    MonthlyTest: 'green',
};

// ── GeoSphere Warn-API – Typ- und Level-Tabellen (shared by atAlert + uwz) ──────────
const GEOSPHERE_WARN_TYPE = {
    1: 'Sturm',
    2: 'Regen',
    3: 'Schnee',
    4: 'Glatteis',
    5: 'Gewitter',
    6: 'Hitze',
    7: 'Kälte',
};

const GEOSPHERE_WARN_LEVEL = {
    1: 'yellow',  // Gelb
    2: 'yellow',  // Orange – mapped to yellow in our 3-state model
    3: 'red',     // Rot
};

// ── Fire: Waldbrandindex (WBI) & NASA FIRMS Hotspots ────────────────────────
function calculateWBI(temp, humidity, windKmH, rainMm) {
    // Simplified Waldbrandindex (WBI) logic inspired by BOKU/ZAMG
    // returns 1 (low) to 5 (extreme)
    if (temp === null || humidity === null) return 1;

    let score = 0;
    if (temp > 20) score += 1;
    if (temp > 25) score += 1;
    if (temp > 30) score += 1;

    if (humidity < 50) score += 1;
    if (humidity < 35) score += 1;
    if (humidity < 25) score += 1;

    if (windKmH > 20) score += 1;
    if (windKmH > 40) score += 1;

    if (rainMm > 0.5) score -= 2;
    if (rainMm > 5) score -= 5;

    const index = Math.max(1, Math.min(5, Math.floor(score / 2) + 1));
    return index;
}

async function fetchFireData() {
    const NASA_KEY = process.env.NASA_FIRMS_KEY || '1433f5fc2df52ddc1c7c17d45445e2dd';

    // Bounding Box approx 20km around 1020 Wien
    const area = [
        LOCATION.lon - 0.2, // minLon
        LOCATION.lat - 0.15, // minLat
        LOCATION.lon + 0.2, // maxLon
        LOCATION.lat + 0.15  // maxLat
    ].join(',');

    const sources = [
        { name: 'NASA FIRMS (VIIRS SNPP)', url: `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${NASA_KEY}/VIIRS_SNPP_NRT/${area}/1` },
        { name: 'NASA FIRMS (MODIS)', url: `https://firms.modaps.eosdis.nasa.gov/api/country/csv/${NASA_KEY}/MODIS_NRT/AUT/1` }
    ];

    if (NASA_KEY === 'YOUR_NASA_MAP_KEY') {
        return { activeHotspots: 0, source: 'NASA (Key fehlt)', alert: false };
    }

    try {
        // We only check VIIRS for high-res local monitoring
        const res = await withRetry(async () => {
            const r = await fetch(sources[0].url);
            if (!r.ok) throw new Error(`NASA API error: ${r.status}`);
            return r;
        });
        const csv = await res.text();
        const lines = csv.trim().split('\n');
        const hotspots = lines.length - 1; // Subtract header

        return {
            activeHotspots: hotspots > 0 ? hotspots : 0,
            source: 'NASA FIRMS Satelliten-Monitoring',
            alert: hotspots > 0
        };
    } catch (err) {
        console.warn(`NASA FIRMS failed: ${err.message}`);
        return { activeHotspots: 0, source: 'NASA (Offline)', alert: false };
    }
}

async function fetchSnowData() {
    return withRetry(async () => {
        const now = new Date();
        const fmt = (d) => d.toISOString().slice(0, 19);
        const q = new URLSearchParams({
            start: fmt(new Date(now - 2 * 60 * 60 * 1000)), // Query last 2h to be safe
            end: fmt(now),
            lat_lon: `${LOCATION.lat},${LOCATION.lon}`,
            parameters: 'snow_depth'
        });
        const url = `https://dataset.api.hub.geosphere.at/v1/timeseries/historical/snowgrid_cl-v2-1d-1km?${q}`;
        const data = await fetchJSON(url, {}, 'GeoSphere SNOWGRID');
        const depth = data.features?.[0]?.properties?.parameters?.snow_depth?.data?.at(-1) ?? 0;

        return {
            value: depth,
            unit: 'm',
            source: 'GeoSphere Austria (SNOWGRID)',
            sourceUrl: 'https://www.geosphere.at/'
        };
    });
}

async function fetchSpaceWeatherData() {
    return withRetry(async () => {
        // Fetch both NOAA Scales and Planetary K-index in parallel
        const [scalesRes, kpRes] = await Promise.allSettled([
            fetchJSON('https://services.swpc.noaa.gov/products/noaa-scales.json', {}, 'NOAA Scales'),
            fetchJSON('https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json', {}, 'NOAA K-Index')
        ]);

        let g = 0, s = 0, r = 0;
        if (scalesRes.status === 'fulfilled') {
            const data = scalesRes.value;
            const current = data['0'] || {};
            g = parseInt(current.G?.Scale) || 0;
            s = parseInt(current.S?.Scale) || 0;
            r = parseInt(current.R?.Scale) || 0;
        }

        let kp = 0;
        if (kpRes.status === 'fulfilled') {
            const data = kpRes.value;
            // K-index JSON format: [["time_tag","Kp",...], ["2024-02-24...", "2.33", ...]]
            // Latest value is the last element
            const latest = data.at(-1);
            if (latest && latest[1]) {
                kp = parseFloat(latest[1]);
            }
        }

        // The alert level is primarily driven by Kp (G-scale equivalent)
        // Kp 5 = G1, Kp 6 = G2, Kp 7 = G3, Kp 8 = G4, Kp 9 = G5
        const maxScaleLevel = Math.max(g, s, r);

        return {
            value: kp,
            unit: 'Kp',
            level: kp, // We return kp as value, alertLevel evaluator will use it
            scales: { g, s, r },
            source: 'NOAA Space Weather Prediction Center',
            sourceUrl: 'https://www.spaceweather.gov/'
        };
    });
}

async function fetchUVData() {
    return withRetry(async () => {
        const url = `https://currentuvindex.com/api/v1/uvi?latitude=${LOCATION.lat}&longitude=${LOCATION.lon}`;
        const data = await fetchJSON(url, {}, 'CurrentUVIndex');
        const uvHistory = [...(data.history || []).map(h => h.uvi), data.now?.uvi].filter(v => v !== null && v !== undefined);
        return {
            uvi: data.now?.uvi ?? null,
            history: uvHistory,
            source: 'currentuvindex.com (NOAA Data)',
            sourceUrl: 'https://currentuvindex.com/'
        };
    });
}

async function fetchPowerOutageData() {
    return withRetry(async () => {
        const url = 'https://www.wienernetze.at/stromversorgung';
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok) throw new Error(`Wiener Netze error: ${res.status}`);
        const html = await res.text();

        // Target phrase for normal operation
        const okPhrase = 'Derzeit sind alle Kundinnen und Kunden im Versorgungsgebiet der Wiener Netze versorgt.';
        const isOk = html.includes(okPhrase);

        // ── District-2 detection ─────────────────────────────────────────────
        // Red alarm is ONLY triggered when the outage affects the 2nd Bezirk
        // (Leopoldstadt), where Schüttelstraße 79 & 81 is located.
        // We search the HTML for district-specific identifiers.
        const DISTRICT_2_KEYWORDS = [
            'Leopoldstadt',
            '2. Bezirk',
            '1020',
            // Major streets / landmarks of Wien 1020
            'Schüttelstraße', 'Schuttelstrasse',
            'Praterstern', 'Praterstraße', 'Praterstrasse',
            'Taborstraße', 'Taborstrasse',
            'Nordbahnstraße', 'Nordbahnstrasse',
            'Lassallestraße', 'Lassallestrasse',
            'Engerthstraße', 'Engerthstrasse',
            'Ausstellungsstraße', 'Ausstellungsstrasse',
            'Mexikoplatz',
            'Handelskai',
            'Castellezgasse',
            'Rembrandtstraße', 'Rembrandtstrasse',
        ];

        const affectsDistrict2 = !isOk &&
            DISTRICT_2_KEYWORDS.some(kw => html.includes(kw));

        return {
            status: isOk ? 1 : 2,
            affectsDistrict2,
            message: isOk
                ? 'Normalbetrieb'
                : affectsDistrict2
                    ? 'Störung / Ausfall im 2. Bezirk (Leopoldstadt) gemeldet'
                    : 'Störung / Ausfall gemeldet (außerhalb 2. Bezirk)',
            source: 'Wiener Netze Statusseite',
            sourceUrl: url
        };
    });
}

async function fetchWeatherForecast() {
    return withRetry(async () => {
        const url = 'https://api.open-meteo.com/v1/forecast?latitude=48.2092&longitude=16.4050&hourly=temperature_2m,precipitation_probability,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_speed_10m_max&timezone=Europe%2FBerlin';
        const data = await fetchJSON(url, {}, 'Open-Meteo Forecast');
        return data;
    });
}

async function fetchPressureHistory() {
    return withRetry(async () => {
        const now = new Date();
        const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const url = `https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?station_ids=11034&parameters=P&start=${start.toISOString()}&end=${now.toISOString()}`;
        const data = await fetchJSON(url, {}, 'GeoSphere Pressure History');
        const values = data.features?.[0]?.properties?.parameters?.P?.data ?? [];
        
        const validValues = values.filter(v => v !== null);
        const current = validValues.length > 0 ? validValues[validValues.length - 1] : null;
        
        let trend = '→';
        if (validValues.length >= 2) {
            const curr = validValues[validValues.length - 1];
            const prevIndex = Math.max(0, validValues.length - 7);
            const prev = validValues[prevIndex];
            if (curr > prev + 0.1) trend = '↑';
            else if (curr < prev - 0.1) trend = '↓';
        }

        return {
            value: current,
            trend,
            history: validValues,
            source: 'GeoSphere Österreich',
            sourceUrl: 'https://www.geosphere.at/'
        };
    });
}

async function fetchTempHistory() {
    return withRetry(async () => {
        const now = new Date();
        const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const url = `https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?station_ids=11034&parameters=TL&start=${start.toISOString()}&end=${now.toISOString()}`;
        const data = await fetchJSON(url, {}, 'GeoSphere Temperature History');
        const values = data.features?.[0]?.properties?.parameters?.TL?.data ?? [];
        
        const validValues = values.filter(v => v !== null);
        
        return {
            history: validValues,
            source: 'GeoSphere Österreich',
            sourceUrl: 'https://www.geosphere.at/'
        };
    });
}

async function fetchWindHumHistory() {
    return withRetry(async () => {
        const now = new Date();
        const start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        const url = `https://dataset.api.hub.geosphere.at/v1/station/historical/tawes-v1-10min?station_ids=11034&parameters=FF,RF&start=${start.toISOString()}&end=${now.toISOString()}`;
        const data = await fetchJSON(url, {}, 'GeoSphere Wind/Hum History');
        const ffValues = data.features?.[0]?.properties?.parameters?.FF?.data ?? [];
        const rfValues = data.features?.[0]?.properties?.parameters?.RF?.data ?? [];
        
        // Convert wind from m/s to km/h
        const windHistory = ffValues.map(v => v !== null ? Math.round(v * 3.6) : null).filter(v => v !== null);
        const humHistory = rfValues.filter(v => v !== null);
        
        return {
            windHistory,
            humHistory,
            source: 'GeoSphere Österreich',
            sourceUrl: 'https://www.geosphere.at/'
        };
    });
}

async function fetchBlackoutStatus() {
    return withRetry(async () => {
        const url = 'https://dat.netzfrequenzmessung.de:9080/frequenz.xml';
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok) throw new Error(`Netzfrequenz check failed: ${res.status}`);

        const text = await res.text();
        const match = text.match(/<f>([^<]+)<\/f>/);
        if (!match) throw new Error('Invalid frequency data format');
        
        const frequency = parseFloat(match[1]);
        if (isNaN(frequency)) throw new Error('Invalid frequency data');

        let status = 1; // Green
        let message = 'Normalbetrieb';

        // Official thresholds for UCTE (Continental Europe)
        // 49.90 - 50.10: Normal
        // < 49.90 or > 50.10: Disturbance
        // < 49.80 or > 50.20: Major Disturbance
        if (frequency < 49.80 || frequency > 50.20) {
            status = 3; // Red
            message = 'Kritische Abweichung!';
        } else if (frequency < 49.90 || frequency > 50.10) {
            status = 2; // Yellow
            message = 'Erhöhte Netzbelastung';
        }

        return {
            status,
            value: frequency,
            unit: 'Hz',
            message,
            source: 'Netzfrequenzmessung.de',
            sourceUrl: 'https://netzfrequenzmessung.de/'
        };
    });
}

const TRAFFIC_CORRIDORS = [
    { name: 'Schüttelstr.', lat: 48.2032, lon: 16.4018 },
    { name: 'Stadionbr.', lat: 48.1984, lon: 16.4105 },
    { name: 'Franzensbr.', lat: 48.2089, lon: 16.3944 },
    { name: 'Prater', lat: 48.2136, lon: 16.4014 },
];

async function fetchTomTomTraffic() {
    const apiKey = (globalThis.Netlify?.env?.get?.('TOMTOM_API_KEY') ?? process.env.TOMTOM_API_KEY)?.trim();
    if (!apiKey) return { ok: false, reason: 'no_key' };

    const results = await Promise.allSettled(
        TRAFFIC_CORRIDORS.map(async (c) => {
            const url = `https://api.tomtom.com/traffic/services/4/flowSegmentData/relative0/10/json?point=${c.lat},${c.lon}&unit=KMPH&key=${encodeURIComponent(apiKey)}`;
            const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const json = await res.json();
            const seg = json.flowSegmentData;
            if (!seg || !Number.isFinite(seg.freeFlowSpeed) || seg.freeFlowSpeed <= 0) {
                throw new Error('invalid flowSegmentData');
            }
            const ratio = seg.roadClosure
                ? 0
                : Math.max(0, Math.min(1, seg.currentSpeed / seg.freeFlowSpeed));
            const congestionPct = Math.round((1 - ratio) * 100);
            const level = seg.roadClosure || ratio < 0.45
                ? 'red'
                : (ratio < 0.75 ? 'yellow' : 'green');
            return {
                name: c.name,
                currentSpeed: Math.round(seg.currentSpeed),
                freeFlowSpeed: Math.round(seg.freeFlowSpeed),
                congestionPct,
                closed: Boolean(seg.roadClosure),
                level,
                ratio,
            };
        })
    );

    const corridors = results
        .filter((r) => r.status === 'fulfilled')
        .map((r) => r.value);

    if (corridors.length === 0) {
        const firstErr = results.find((r) => r.status === 'rejected')?.reason?.message ?? 'no_data';
        console.warn(`TomTom Traffic failed: ${firstErr}`);
        return { ok: false, reason: firstErr };
    }

    const avgRatio = corridors.reduce((sum, c) => sum + c.ratio, 0) / corridors.length;
    const densityPct = Math.round((1 - avgRatio) * 100);
    const redCount = corridors.filter((c) => c.level === 'red').length;
    const yellowCount = corridors.filter((c) => c.level === 'yellow').length;
    const anyClosed = corridors.some((c) => c.closed);

    let status = 1;
    let label = 'Frei';
    if (anyClosed || redCount >= 2 || avgRatio < 0.50) {
        status = 3;
        label = anyClosed ? 'Sperre' : 'Stau';
    } else if (redCount >= 1 || yellowCount >= 2 || avgRatio < 0.75) {
        status = 2;
        label = 'Zähfließend';
    }

    return {
        ok: true,
        reason: 'ok',
        status,
        densityPct,
        label,
        corridors: corridors.map(({ ratio, ...rest }) => rest),
    };
}

async function fetchWienerLinienTraffic() {
    return withRetry(async () => {
        const url = 'https://www.wienerlinien.at/ogd_realtime/trafficInfoList';
        const res = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`WL Traffic check failed: ${res.status}`);

        const json = await res.json();
        // Exclude category 1 ("aufzugsinfo" / elevator outages inside stations)
        const trafficInfos = (json.data?.trafficInfos ?? []).filter(
            (info) => info.refTrafficInfoCategoryId !== 1
        );

        // Local surface lines & specific street keywords around Schüttelstraße 79/81
        const relevantLines = ['80A', '1', '77A'];
        const areaKeywords = ['Schüttelstraße', 'Stadionbrücke', 'Franzensbrücke', 'Ausstellungsstraße', 'Engerthstraße', 'Laufbergergasse', 'Weißgerberlände'];

        const localDisruptions = [];
        const lineDisruptions = [];
        for (const info of trafficInfos) {
            const text = `${info.title || ''} ${info.description || ''}`.toLowerCase();
            const lines = info.relatedLines ?? [];
            const hasArea = areaKeywords.some(kw => text.includes(kw.toLowerCase()));
            const hasLine = lines.some(l => relevantLines.includes(l));
            if (hasArea) localDisruptions.push(info);
            else if (hasLine) lineDisruptions.push(info);
        }

        const classify = (list) => {
            if (!list.length) return { status: 1, message: 'Freie Zufahrt', disruption: null, detail: null };
            const critical = list.find(d =>
                (d.title || '').toLowerCase().includes('sperre') ||
                (d.description || '').toLowerCase().includes('gesperrt')
            );
            const target = critical || list[0];
            const detail = target.description
                ? `${target.title}: ${target.description}`
                : target.title;
            return {
                status: critical ? 3 : 2,
                message: target.title,
                disruption: target.title,
                detail,
            };
        };

        const local = classify(localDisruptions);
        const fallback = classify([...localDisruptions, ...lineDisruptions]);
        return {
            ...fallback,
            localStatus: local.status,
            localDisruption: local.disruption,
            localDetail: local.detail,
        };
    }, 2, 1000);
}

async function fetchTrafficStatus() {
    const [tomtomRes, wlRes] = await Promise.allSettled([
        fetchTomTomTraffic(),
        fetchWienerLinienTraffic(),
    ]);

    const tomtomRaw = tomtomRes.status === 'fulfilled' ? tomtomRes.value : { ok: false, reason: 'error' };
    const tomtom = tomtomRaw?.ok ? tomtomRaw : null;
    const wl = wlRes.status === 'fulfilled' ? wlRes.value : null;

    if (!tomtom && !wl) {
        throw new Error(wlRes.reason?.message || 'All traffic data sources failed');
    }

    // Only local Schüttelstraße-area WL disruptions override status when TomTom is active
    const wlEffectiveStatus = tomtom ? (wl?.localStatus ?? 1) : (wl?.status ?? 1);
    const wlDisruption = tomtom ? (wl?.localDisruption ?? null) : (wl?.disruption ?? null);
    const wlDisruptionDetail = tomtom ? (wl?.localDetail ?? null) : (wl?.detail ?? null);
    const status = Math.max(tomtom?.status ?? 1, wlEffectiveStatus);
    const message = wlDisruption
        ? wlDisruption
        : (tomtom ? tomtom.label : (wl?.message ?? 'Freie Zufahrt'));

    const source = tomtom && wl
        ? 'TomTom Traffic & Wiener Linien'
        : (tomtom ? 'TomTom Traffic Flow' : 'Wiener Linien & Google');

    return {
        status,
        value: tomtom ? tomtom.densityPct : status,
        unit: tomtom ? '%' : 'Status',
        densityPct: tomtom?.densityPct ?? null,
        corridors: tomtom?.corridors ?? null,
        tomtomStatus: tomtomRaw?.reason ?? 'unknown',
        wlDisruption,
        wlDisruptionDetail,
        message,
        source,
        sourceUrl: 'https://www.google.com/maps/@48.2032,16.4018,16z/data=!5m1!1e1', // Traffic layer Schüttelstraße 79
        extraLinks: [
            { name: 'WL Betriebsinfo', url: 'https://www.wienerlinien.at/betriebsinfo' },
            { name: 'Baustellen Wien', url: 'https://www.wien.gv.at/verkehr/baustellen/' }
        ]
    };
}

/**
 * Fetches official warnings for the Behördliche Warnungen card.
 *
 * Primary:  GeoSphere Austria Warn-API – expert meteorological warnings
 *           (storm, rain, snow, ice, thunderstorm, heat, cold) as clean JSON.
 * Fallback: AT-Alert HTML scraper – civil protection Cell Broadcast alerts.
 *
 * Data is merged so both sources can contribute simultaneously.
 */
async function fetchATAlertData() {
    // 1. Run both sources concurrently
    const [geoSphereResult, atAlertResult] = await Promise.allSettled([
        fetchGeoSphereWarnings(),
        fetchATAlertHTMLFallback(),
    ]);

    const geoSphere = geoSphereResult.status === 'fulfilled' ? geoSphereResult.value : null;
    const atAlert  = atAlertResult.status  === 'fulfilled' ? atAlertResult.value  : null;

    if (geoSphereResult.status === 'rejected') {
        console.warn('GeoSphere Warn-API failed:', geoSphereResult.reason?.message);
    }
    if (atAlertResult.status === 'rejected') {
        console.warn('AT-Alert fallback failed:', atAlertResult.reason?.message);
    }

    if (!geoSphere && !atAlert) {
        throw new Error('All warning sources failed');
    }

    // 2. Determine combined severity (higher wins)
    const severityRank = { red: 3, yellow: 2, green: 1 };
    const geoLevel = geoSphere?.level ?? 'green';
    const atLevel  = atAlert?.level  ?? 'green';
    const combinedLevel = severityRank[geoLevel] >= severityRank[atLevel] ? geoLevel : atLevel;

    // 3. AT-Alert is dominant whenever it has an active alert (broader scope: terrorism, CBRN, etc.)
    //    Only use GeoSphere title if AT-Alert has nothing active.
    const dominant = (atAlert?.active) ? atAlert : geoSphere;

    const isActive = combinedLevel !== 'green' ||
        (geoSphere?.active ?? false) ||
        (atAlert?.active  ?? false);

    // 4. Collect all individual alert entries – AT-Alert first (civil protection / security)
    const allAlerts = [
        ...(atAlert?.alerts  ?? []),   // civil protection, terrorism, CBRN, weather
        ...(geoSphere?.alerts ?? []),  // meteorological only
    ];

    const sources = [
        atAlert   ? 'AT-Alert' : null,
        geoSphere ? 'GeoSphere Warn-API' : null,
    ].filter(Boolean).join(' + ');

    // GeoSphere as extra link only when it has active meteorological warnings
    const extraLinks = (geoSphere?.count > 0)
        ? [{ name: 'GeoSphere Warnkarte', url: 'https://warnungen.zamg.at/' }]
        : [];

    return {
        active: isActive,
        count: (atAlert?.count ?? 0) + (geoSphere?.count ?? 0),
        level: combinedLevel,
        title: dominant?.title ?? (isActive ? 'Aktive Warnung' : 'Keine Warnungen'),
        description: dominant?.description ?? null,
        // GeoSphere-specific meteorological detail fields
        recommendations: geoSphere?.recommendations ?? null,
        meteoText: geoSphere?.meteoText ?? null,
        warnType: geoSphere?.warnType ?? null,
        warnLevel: geoSphere?.warnLevel ?? null,
        isOrange: geoSphere?.isOrange ?? false,
        alerts: allAlerts,
        // AT-Alert specific fields
        alertLevel: atAlert?.alertLevel ?? null,
        expires: atAlert?.expires ?? null,
        sender: atAlert?.sender ?? null,
        source: sources || 'AT-Alert',
        // AT-Alert is ALWAYS the primary link — covers all official alert types (incl. terrorism, crime)
        sourceUrl: 'https://warnungen.at-alert.at/de',
        extraLinks,
    };
}

/**
 * AT-Alert HTML scraper (fallback for civil protection / Cell Broadcast alerts).
 * Used only when primary GeoSphere Warn-API is unavailable or returns no data.
 */
async function fetchATAlertHTMLFallback() {
    const today = new Date().toISOString().slice(0, 10);
    const userAgent = 'Mozilla/5.0';

    let rawAlerts = [];
    try {
        // Attempt the Next.js page scrape for initialAlerts
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 10000);

        const res = await fetch('https://warnungen.at-alert.at/de', {
            headers: { 'User-Agent': userAgent },
            signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (res.ok) {
            const html = await res.text();
            const scraped = scrapeATAlertHTML(html);
            if (scraped) rawAlerts = scraped;
        }
    } catch (err) {
        console.warn('AT-Alert HTML scrape failed:', err.message);
        return { active: false, count: 0, level: 'green', alerts: [], source: 'AT-Alert (offline)' };
    }

    const now = new Date();
    const activeAlerts = rawAlerts
        .filter((a) => a.alert_level !== 'MonthlyTest')
        .filter((a) => new Date(a.info_expires) > now)
        .filter((a) => {
            if (!a.polygons?.length) return true; // No polygon = nationwide
            return a.polygons.some((poly) => pointInPolygon(LOCATION.lat, LOCATION.lon, poly));
        });

    if (!activeAlerts.length) {
        return { active: false, count: 0, level: 'green', alerts: [], source: 'AT-Alert (keine Warnungen)' };
    }

    const severityOrder = ['Extreme', 'Severe', 'Moderate', 'Minor'];
    activeAlerts.sort((a, b) => severityOrder.indexOf(a.alert_level) - severityOrder.indexOf(b.alert_level));
    const top = activeAlerts[0];

    return {
        active: true,
        count: activeAlerts.length,
        level: AT_ALERT_LEVEL_MAP[top.alert_level] ?? 'yellow',
        title: top.title ?? top.info_area_description ?? 'Warnung',
        description: top.description ?? top.info_description ?? null,
        alertLevel: top.alert_level,
        expires: top.info_expires,
        sender: top.sender,
        alerts: activeAlerts.map(a => ({
            type: a.type ?? 'AT-Alert',
            level: AT_ALERT_LEVEL_MAP[a.alert_level] ?? 'yellow',
            text: a.title ?? a.info_area_description ?? '',
        })),
        source: 'AT-Alert (Scraper)',
    };
}

// ── Pandemic & Influenza: WHO DON + MedUni Wien Map ──────────────────────────
async function fetchPandemicData() {
    return withRetry(async () => {
        // 1. Fetch WHO News
        const whoUrl = 'https://www.who.int/api/news/diseaseoutbreaknews?$top=15';
        const medUniUrl = 'https://viro.meduniwien.ac.at/fileadmin/content/OE/virologie/dokumente/Virus_Epidemiogie/RespiratorischeViren/ATKarte.svg';

        const [whoRes, medUniRes] = await Promise.allSettled([
            fetch(whoUrl, { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' } }),
            fetch(medUniUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } })
        ]);

        let whoData = null;
        if (whoRes.status === 'fulfilled' && whoRes.value.ok) {
            const contentType = whoRes.value.headers.get('content-type');
            if (contentType && contentType.includes('application/json')) {
                whoData = await whoRes.value.json();
            } else {
                console.warn('WHO API: Expected JSON but received', contentType);
            }
        }

        let influenzaLevel = 'green';
        let influenzaSource = '';
        const medUniDetailUrl = 'https://viro.meduniwien.ac.at/forschung/virus-epidemiologie-2/ueberwachung-der-zirkulation-respiratorischer-viren-in-oesterreich/influenza-diagnostisches-influenza-netzwerk-oesterreich-dinoe/';

        if (medUniRes.status === 'fulfilled' && medUniRes.value.ok) {
            const svg = await medUniRes.value.text();

            const wienMatch = svg.match(/class="Wien"[^>]*fill="([^"]+)"/);
            const wienColor = wienMatch?.[1]?.toLowerCase() ?? '';

            if (wienColor.includes('red') || wienColor === '#ff0000') {
                influenzaLevel = 'red';
            } else if (wienColor.includes('orange') || wienColor === '#ffa500' || wienColor.includes('yellow') || wienColor === '#ffff00') {
                influenzaLevel = 'yellow';
            } else {
                influenzaLevel = 'green';
            }
            influenzaSource = 'MedUni Wien Map';
        }

        // 2. Evaluate WHO Relevance
        const alerts = whoData?.value ?? [];
        const now = new Date();
        const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);

        const relevantAlerts = alerts
            .filter((a) => new Date(a.PublicationDateAndTime) > thirtyDaysAgo)
            .map((a) => {
                const text = `${a.Title} ${a.Summary ?? ''}`.toLowerCase();
                let score = 0;
                if (text.includes('austria') || text.includes('österreich') || text.includes('vienna') || text.includes('wien')) score = 100;
                else if (/germany|deutschland|slovakia|slovakei|czech|tschechien|hungary|ungarn|slovenia|slowenien|italy|italien|switzerland|schweiz/.test(text)) score = 50;
                else if (text.includes('europe') || text.includes('global') || text.includes('pandemic')) score = 25;
                return { ...a, relevanceScore: score };
            })
            .filter((a) => a.relevanceScore > 0)
            .sort((a, b) => b.relevanceScore - a.relevanceScore);

        const topWho = relevantAlerts[0];
        let whoLevel = 'green';
        if (topWho) {
            whoLevel = topWho.relevanceScore === 100 ? 'red' : 'yellow';
            if (topWho.relevanceScore === 25 && !/mpox|influenza|h5n1|cholera|ebola/.test(topWho.Title.toLowerCase())) whoLevel = 'green';
        }

        // 3. Combine Results
        const severityRank = { red: 3, yellow: 2, green: 1, unknown: 0 };
        const finalLevel = severityRank[whoLevel] >= severityRank[influenzaLevel] ? whoLevel : influenzaLevel;

        const activeWarnings = [];
        const details = [];

        if (whoLevel !== 'green' && topWho) {
            activeWarnings.push(`WHO: ${topWho.Title}`);
        }

        if (influenzaLevel !== 'green') {
            activeWarnings.push(`Influenza: ${influenzaLevel === 'red' ? 'Welle' : 'Aktivität'} (MedUni Wien)`);
        }

        if (topWho) {
            details.push({
                name: topWho.Title,
                url: topWho.Url ? (topWho.Url.startsWith('http') ? topWho.Url : `https://www.who.int${topWho.Url}`) : 'https://www.who.int/emergencies/disease-outbreak-news'
            });
        }

        details.push({
            name: 'Influenza-Überwachung',
            url: medUniDetailUrl
        });

        return {
            active: finalLevel !== 'green',
            level: finalLevel,
            title: finalLevel !== 'green' ? activeWarnings.join(' + ') : 'Keine aktuellen Warnungen',
            summary: finalLevel === 'green' && topWho ? `Info (WHO): ${topWho.Title}` : null,
            details: details,
            source: `WHO DON${influenzaSource ? ' + ' + influenzaSource : ''}`,
            date: topWho?.PublicationDateAndTime ?? now.toISOString(),
        };
    });
}

// ── Fetch GeoSphere Austria data ─────────────────────────────────────────────
async function fetchWeather() {
    for (let offset = 1; offset <= 3; offset++) {
        try {
            const data = await withRetry(async () => {
                const url = buildGeoSphereUrl(offset);
                const json = await fetchJSON(url, { headers: { Accept: 'application/json' } }, 'GeoSphere API');
                const features = json.features ?? [];
                if (!features.length) throw new Error('No feature data');
                return features[0].properties.parameters;
            });

            const last = (key) => (data[key]?.data ?? []).at(-1) ?? null;
            const uu = last('UU');
            const vv = last('VV');
            const windMs = uu != null && vv != null ? Math.sqrt(uu ** 2 + vv ** 2) : null;

            const pData = data['P0']?.data ?? [];
            const pressureHpa = pData.at(-1) != null ? pData.at(-1) / 100 : null;
            let pressureTrend = '→';
            if (pData.length >= 2) {
                const curr = pData.at(-1);
                const prev = pData.at(-2);
                if (curr > prev) pressureTrend = '↑';
                else if (curr < prev) pressureTrend = '↓';
            }

            const result = {
                tempC: last('T2M'),
                rainMmH: last('RR'),
                windKmH: windMs != null ? Math.round(windMs * 3.6) : null,
                humidity: last('RH2M'),
                pressureHpa,
                pressureTrend
            };

            if (result.tempC !== null) {
                if (offset > 1) console.log(`GeoSphere: Using data with ${offset}h offset as fallback.`);
                return result;
            }
        } catch (err) {
            if (offset === 3) throw err;
            console.warn(`GeoSphere: Failed at offset ${offset}h: ${err.message}. Trying next offset...`);
        }
    }
    throw new Error('GeoSphere API: No data found after trying multiple time windows');
}
// ── GeoSphere Warn API: Official meteorologist-issued warnings per GPS coordinate ─
/** Parses German datetime strings like "27.03.2023 18:00" into a UTC Date. */
function parseDEDate(str) {
    if (!str) return new Date(0);
    const [datePart, timePart = '00:00'] = str.split(' ');
    const [day, month, year] = datePart.split('.');
    const [hours, minutes] = timePart.split(':');
    return new Date(Date.UTC(+year, +month - 1, +day, +hours, +minutes));
}

async function fetchGeoSphereWarnings() {
    return withRetry(async () => {
        const url = `https://warnungen.zamg.at/wsapp/api/getWarningsForCoords?lon=${LOCATION.lon}&lat=${LOCATION.lat}&lang=de`;
        const data = await fetchJSON(url, {}, 'GeoSphere Warn API');

        // The API wraps each warning's fields under .properties
        const rawWarnings = (data.properties?.warnings ?? []).map(w => w.properties ?? w);
        const now = new Date();

        const activeWarnings = rawWarnings.filter(w => parseDEDate(w.end) > now);

        if (!activeWarnings.length) {
            return {
                active: false,
                level: 'green',
                count: 0,
                warnings: [],
                alerts: [],
                title: 'Keine Unwetterwarnungen',
                location: data.properties?.location?.properties?.name ?? 'Wien',
                source: 'GeoSphere Austria Warn API',
                sourceUrl: 'https://warnungen.zamg.at/'
            };
        }

        const maxLevelId = Math.max(...activeWarnings.map(w => w.warnstufeid ?? 0));
        // warnstufeid: 1=Gelb, 2=Orange (→ yellow), 3=Rot
        const levelMap = { 0: 'green', 1: 'yellow', 2: 'yellow', 3: 'red' };
        const level = levelMap[Math.min(maxLevelId, 3)] ?? 'yellow';

        return {
            level,
            count: activeWarnings.length,
            warnings: activeWarnings.map(w => ({
                id: w.warnid,
                typeId: w.warntypid,
                levelId: w.warnstufeid,
                text: w.text,
                begin: w.begin,
                end: w.end,
                auswirkungen: w.auswirkungen ?? null,
                empfehlungen: w.empfehlungen ?? null,
                meteotext: w.meteotext ?? null
            })),
            location: data.properties?.location?.properties?.name ?? 'Wien',
            source: 'GeoSphere Austria Warn API',
            sourceUrl: 'https://warnungen.zamg.at/'
        };
    });
}

async function fetchUWZWarnings() {
    return withRetry(async () => {
        const [mainRes, wienRes] = await Promise.all([
            fetch('https://uwz.at/'),
            fetch('https://uwz.at/de/s/wien')
        ]);

        if (!mainRes.ok || !wienRes.ok) throw new Error('UWZ fetch failed');

        const mainHtml = await mainRes.text();
        const wienHtml = await wienRes.text();

        // Helper to extract level from sidebar HTML
        const extractLevel = (html, regionName) => {
            // Find the region name, then look for the next indicator class
            const escapedName = regionName.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
            const regex = new RegExp(`${escapedName}[^>]*[\\s\\S]*?indicator--([a-z]+)`, 'i');
            const match = html.match(regex);
            return match ? match[1] : 'no';
        };

        const wienLevelRaw = extractLevel(mainHtml, 'Wien');
        const leoLevelRaw = extractLevel(wienHtml, 'Leopoldstadt');

        const mapLevel = (raw) => {
            if (raw === 'no') return 'green';
            if (raw === 'forewarn' || raw === 'moderate') return 'yellow';
            if (raw === 'heavy' || raw === 'extreme') return 'red';
            return 'green';
        };

        const mapText = (raw) => {
            const texts = { no: 'Keine Warnung', forewarn: 'Vorwarnung', moderate: 'Unwetter', heavy: 'Starkes Unwetter', extreme: 'Sehr starkes Unwetter' };
            return texts[raw] || 'Unbekannt';
        };

        return {
            wien: { level: mapLevel(wienLevelRaw), text: mapText(wienLevelRaw) },
            leopoldstadt: { level: mapLevel(leoLevelRaw), text: mapText(leoLevelRaw) },
            source: 'Österreichische Unwetterzentrale (UWZ)',
            sourceUrl: 'https://uwz.at/'
        };
    });
}
async function fetchThunderstormData() {
    return withRetry(async () => {
        const data = await fetchJSON('https://warnungen.zamg.at/wsapp/api/getGewitterAuto', {}, 'Thunderstorm API');

        // Vienna municipalities start with 9 (90101 to 92301)
        const wienFeatures = (data.features || []).filter(f =>
            f.properties?.gemeindenr?.toString().startsWith('9')
        );

        const maxIntensity = wienFeatures.reduce((max, f) =>
            Math.max(max, f.properties.intensitaet || 0), 0
        );

        const levels = ['green', 'yellow', 'red']; // 0: green, 1: yellow, 2+: red
        const level = levels[Math.min(maxIntensity, 2)];
        const messages = ['Keine Gewitterzellen', 'Moderate Gewitteraktivität', 'Starke Gewitterzellen / Hagelgefahr!', 'Extreme Gewitterzellen / HAGEL-ALARM!'];
        const message = messages[Math.min(maxIntensity, 3)];

        return {
            level,
            intensity: maxIntensity,
            message,
            count: wienFeatures.length,
            source: 'GeoSphere Austria (ZAMG)',
            sourceUrl: 'https://warnungen.zamg.at/wsapp/de/gewitter/heute/',
            extraLinks: [
                { name: 'Hagelradar', url: 'https://warnungen.zamg.at/wsapp/de/hagel/heute/' }
            ]
        };
    });
}

// ── Core: Fetch all alert data and return status object ─────────────────────
export async function fetchAlertData() {
    const timestamp = new Date().toISOString();
    const severityRank = { green: 0, yellow: 1, red: 2, unknown: -1 };

    console.log(`[${timestamp}] Starting data fetch...`);

    try {
        const results = await Promise.allSettled([
            fetchWeather(),
            fetchFloodData(),
            fetchRadiationData(),
            fetchAirQualityData(),
            fetchEarthquakeData(),
            fetchATAlertData(),
            fetchPandemicData(),
            fetchFireData(),
            fetchSpaceWeatherData(),
            fetchPowerOutageData(),
            fetchWeatherForecast(),       // index 10
            fetchPressureHistory(),
            fetchBlackoutStatus(),
            fetchTrafficStatus(),
            fetchSnowData(),
            fetchUWZWarnings(),
            fetchThunderstormData(),
            fetchUVData(),
            fetchRemoteRadiationData(),
            fetchGeoSphereWarnings(),     // index 19 – official GeoSphere warnings (primary UWZ replacement)
            fetchTempHistory(),           // index 20 - 24h temperature history
            fetchWindHumHistory(),        // index 21 - 24h wind and humidity history
        ]);

        const sourceNames = ['Weather/GeoSphere', 'Flood/DanubeAlert', 'Radiation/IMIS', 'AirQuality/MA22', 'Earthquake/GeoSphere', 'AT-Alert', 'Pandemic/WHO', 'Fire/NASA', 'SpaceWeather/NOAA', 'Power/WienerNetze', 'Weather/OpenMeteo', 'Pressure/GeoSphere', 'Blackout/Netzfrequenz', 'Traffic/VPI', 'Snow/SNOWGRID', 'UWZ', 'Thunderstorm/ZAMG', 'UVIndex', 'RemoteRadiation/BfS+Border', 'GeoSphere/WarnAPI', 'TempHistory/GeoSphere', 'WindHumHistory/GeoSphere'];

        const isUnavailable = (r) => r.status === 'rejected' && r.reason instanceof SourceUnavailableError;
        const errors = results
            .map((r, i) => r.status === 'rejected' && !isUnavailable(r) ? `${sourceNames[i]}: ${r.reason.message}` : null)
            .filter(Boolean);
        const radiationUnavailableReason = isUnavailable(results[2]) ? results[2].reason.message : null;

        const weather = results[0].status === 'fulfilled' ? results[0].value : null;
        const floodData = results[1].status === 'fulfilled' ? results[1].value : null;
        const radiationData = results[2].status === 'fulfilled' ? results[2].value : null;
        const airQualityData = results[3].status === 'fulfilled' ? results[3].value : null;
        const earthquakeData = results[4].status === 'fulfilled' ? results[4].value : null;
        const atAlertData = results[5].status === 'fulfilled' ? results[5].value : null;
        const pandemicData = results[6].status === 'fulfilled' ? results[6].value : null;
        const fireData = results[7].status === 'fulfilled' ? results[7].value : null;
        const spaceData = results[8].status === 'fulfilled' ? results[8].value : null;
        const powerData = results[9].status === 'fulfilled' ? results[9].value : { level: 'unknown' };
        const forecastData = results[10].status === 'fulfilled' ? results[10].value : null;
        const pressureData = results[11].status === 'fulfilled' ? results[11].value : { level: 'unknown' };
        const blackoutData = results[12].status === 'fulfilled' ? results[12].value : { level: 'unknown' };
        const trafficData = results[13].status === 'fulfilled' ? results[13].value : { level: 'unknown' };
        const snowData = results[14].status === 'fulfilled' ? results[14].value : { level: 'unknown' };
        const uwzData = results[15].status === 'fulfilled' ? results[15].value : { level: 'unknown' };
        const thunderData = results[16].status === 'fulfilled' ? results[16].value : { level: 'unknown' };
        const uvData = results[17].status === 'fulfilled' ? results[17].value : { level: 'unknown' };
        const remoteRadData = results[18].status === 'fulfilled' ? results[18].value : null;
        const geoWarnData = results[19].status === 'fulfilled' ? results[19].value : null;
        const tempHistoryData = results[20].status === 'fulfilled' ? results[20].value : null;
        const windHumHistoryData = results[21].status === 'fulfilled' ? results[21].value : null;

        if (!weather && !floodData && !radiationData && !airQualityData && !earthquakeData && !atAlertData && !pandemicData && !fireData && !spaceData && !powerData && !snowData && !uwzData && !thunderData && !uvData && !remoteRadData) {
            throw new Error('All data sources failed.');
        }

        const heatTempLevel = weather ? alertLevel(weather.tempC ?? 0, THRESHOLDS.heat) : 'unknown';
        const uvIndexLevel = uvData ? alertLevel(uvData.uvi ?? 0, THRESHOLDS.uv) : 'unknown';
        const heatLevel = severityRank[heatTempLevel] > severityRank[uvIndexLevel] ? heatTempLevel : uvIndexLevel;

        const windLevel = weather ? alertLevel(weather.windKmH ?? 0, THRESHOLDS.wind) : 'unknown';
        const rainLevel = weather ? alertLevel(weather.rainMmH ?? 0, THRESHOLDS.rain) : 'unknown';
        const floodLevel = floodData ? alertLevel(floodData.pegelCm ?? 0, THRESHOLDS.flood) : 'unknown';
        const radiationLevel = radiationData ? alertLevel(radiationData.nsvH ?? 0, THRESHOLDS.radiation) : 'unknown';
        const airQualityLevel = (() => {
            if (!airQualityData) return 'unknown';
            const pmLevel = alertLevel(airQualityData.pm10 ?? 0, THRESHOLDS.airQuality);
            const idxLevel = airQualityData.luftIndex ? alertLevel(airQualityData.luftIndex, THRESHOLDS.airQualityIndex) : 'green';
            return severityRank[pmLevel] > severityRank[idxLevel] ? pmLevel : idxLevel;
        })();
        const earthquakeLevel = earthquakeData ? alertLevel(earthquakeData.magnitude ?? 0, THRESHOLDS.earthquake) : 'unknown';
        const atAlertLevel = atAlertData?.level ?? 'unknown';
        const pandemicLevel = pandemicData?.level ?? 'unknown';

        const wbi = weather ? calculateWBI(weather.tempC, weather.humidity, weather.windKmH, weather.rainMmH) : 1;
        let fireLevel = alertLevel(wbi, THRESHOLDS.fire);
        if (fireData?.alert) fireLevel = 'red'; // Upgrade to red if NASA detects hotspot

        const spaceLevel = spaceData ? alertLevel(spaceData.level, THRESHOLDS.space) : 'unknown';
        // Power alert: red ONLY if the outage affects the 2nd Bezirk (Leopoldstadt/1020 Wien).
        // Any other outage in the wider Wiener Netze grid triggers yellow (awareness, not emergency).
        const powerLevel = (() => {
            if (!powerData || powerData.status === 1) return powerData ? 'green' : 'unknown';
            return powerData.affectsDistrict2 ? 'red' : 'yellow';
        })();
        const pressureLevel = pressureData?.level ?? 'green';
        const blackoutLevel = blackoutData?.status ? (blackoutData.status === 3 ? 'red' : (blackoutData.status === 2 ? 'yellow' : 'green')) : 'unknown';

        // Retrieve previous blackout history
        let blackoutHistory = [];
        const pathsToTry = [
            OUTPUT_PATH,
            join(process.cwd(), 'public', 'alert_status.json'),
            'public/alert_status.json',
            'public/alert_status_old.json'
        ];
        for (const p of pathsToTry) {
            try {
                const fileContent = readFileSync(p, 'utf-8');
                const prevData = JSON.parse(fileContent);
                if (prevData?.hazards?.blackout?.history) {
                    blackoutHistory = prevData.hazards.blackout.history;
                    break;
                }
            } catch (err) {
                // ignore and try next path
            }
        }

        // Only append to history if the current data is valid (i.e. not Offline)
        if (blackoutData && blackoutData.source !== 'Offline' && typeof blackoutData.value === 'number') {
            blackoutHistory.push(blackoutData.value);
        }

        // Limit to 24 hours of data (at 5 minute intervals, this is 288 points)
        if (blackoutHistory.length > 288) {
            blackoutHistory = blackoutHistory.slice(blackoutHistory.length - 288);
        }

        // Winterdienst & Glättegefahr Logic (Merged)
        let winterLevel = 'green';
        let winterMessage = 'Sicher';
        const depth = snowData?.value ?? 0;
        const temp = weather?.tempC ?? 10;
        const rain = weather?.rainMmH ?? 0;
        const hum = weather?.humidity ?? 50;

        if (depth >= THRESHOLDS.snow.red || (rain > 2 && temp < 1.0) || (temp <= 0 && rain > 0)) {
            winterLevel = 'red';
            winterMessage = depth >= THRESHOLDS.snow.red ? 'Schneechaos / Räumpflicht!' : 'Gefrierender Regen! ⚠️';
        } else if (depth >= THRESHOLDS.snow.yellow || (rain > 0 && temp < 1.5) || (temp < 1.5 && (rain > 0 || (temp < 0 && hum > 85)))) {
            winterLevel = 'yellow';
            winterMessage = temp < 0 ? 'Überfrierende Nässe / Reif' : 'Schneefall / Glatteisgefahr';
        }

        // UWZ Logic
        // GeoSphere Warn API is the primary source; UWZ scraper is the fallback
        const uwzFallbackLevel = uwzData
            ? (severityRank[uwzData.wien.level] >= severityRank[uwzData.leopoldstadt.level] ? uwzData.wien.level : uwzData.leopoldstadt.level)
            : 'green';
        const uwzLevel = geoWarnData?.level ?? uwzFallbackLevel;
        const thunderLevel = thunderData?.level ?? 'green';
        const trafficLevel = trafficData?.status ? (trafficData.status === 3 ? 'red' : (trafficData.status === 2 ? 'yellow' : 'green')) : 'unknown';

        const levels = [heatLevel, windLevel, rainLevel, floodLevel, radiationLevel, airQualityLevel, earthquakeLevel, atAlertLevel, pandemicLevel, fireLevel, spaceLevel, powerLevel, pressureLevel, blackoutLevel, trafficLevel, winterLevel, uwzLevel, thunderLevel];
        const overallLevel = levels.reduce((max, lvl) => severityRank[lvl] > severityRank[max] ? lvl : max, 'green');

        return {
            fetchedAt: timestamp,
            overall: overallLevel,
            dataSource: 'GeoSphere Austria + danubealert.com + Strahlenschutz.gv.at + Wien.gv.at Luftgütebericht + ZAMG/EMSC Erdbebendienst + AT-Alert + WHO DON + NASA FIRMS + Netzfrequenz.info + IQAir',
            location: { address: 'Schüttelstraße 79 & 81, 1020 Wien', ...LOCATION },
            hazards: {
                heat: {
                    level: heatLevel,
                    value: weather?.tempC ?? null,
                    unit: '°C',
                    uvi: uvData?.uvi ?? null,
                    tempHistory: tempHistoryData?.history ?? [],
                    uvHistory: uvData?.history ?? [],
                    thresholds: THRESHOLDS.heat,
                    uvThresholds: THRESHOLDS.uv,
                    sourceUrl: 'https://warnungen.zamg.at/',
                    extraLinks: [
                        { name: 'UV-Index (UV-Messnetz)', url: 'https://www.uv-index.at/station/?site=Wien&prod=uve' }
                    ]
                },
                wind: {
                    level: windLevel,
                    value: weather?.windKmH ?? null,
                    unit: 'km/h',
                    humidity: weather?.humidity ?? null,
                    windHistory: windHumHistoryData?.windHistory ?? [],
                    humHistory: windHumHistoryData?.humHistory ?? [],
                    thresholds: THRESHOLDS.wind,
                    sourceUrl: 'https://warnungen.zamg.at/'
                },
                rain: {
                    level: rainLevel,
                    value: weather?.rainMmH ?? null,
                    unit: 'mm/h',
                    thresholds: THRESHOLDS.rain,
                    sourceUrl: 'https://warnungen.zamg.at/'
                },
                flood: {
                    level: floodLevel,
                    value: floodData?.pegelCm ?? null,
                    unit: 'cm',
                    trend: floodData?.trend ?? null,
                    history: floodData?.history ?? [],
                    thresholds: THRESHOLDS.flood,
                    source: floodData?.source ?? 'Offline',
                    sourceUrl: 'https://danubealert.com/at/history/schwedenbruecke',
                    extraLinks: [
                        { name: 'EFAS (European Flood Awareness)', url: 'https://www.copernicus.eu/en/european-flood-awareness-system' },
                        { name: 'ERCC (Emergency Response Coordination)', url: 'https://erccportal.jrc.ec.europa.eu/' }
                    ]
                },
                radiation: {
                    level: radiationLevel,
                    value: radiationData?.nsvH ?? null,
                    unit: 'nSv/h',
                    station: radiationData?.station ?? 'Unbekannt',
                    measuredAt: radiationData?.measuredAt ?? null,
                    history: radiationData?.history ?? [],
                    source: radiationData?.source ?? 'Offline',
                    unavailable: radiationUnavailableReason != null,
                    unavailableReason: radiationUnavailableReason,
                    sourceUrl: radiationData?.sourceUrl ?? 'https://remap.jrc.ec.europa.eu/TimeSeriesStandAlone.aspx?stationCode=AT2009&latitude=48.2&longitude=16.41',
                    remoteWarning: remoteRadData?.nearestHighStation ?? null,
                    maxNearbyValue: remoteRadData?.maxNearbyValue ?? 0,
                    extraLinks: [
                        { name: 'EURDEP/REMAP Map', url: 'https://remap.jrc.ec.europa.eu/' }
                    ]
                },
                airQuality: {
                    level: airQualityLevel,
                    value: airQualityData?.value ?? null,
                    unit: airQualityData?.aqi != null ? 'AQI' : 'µg/m³',
                    thresholds: THRESHOLDS.airQuality,
                    pm10: airQualityData?.pm10 ?? null,
                    pm25: airQualityData?.pm25 ?? null,
                    luftIndex: airQualityData?.luftIndex ?? null,
                    aqi: airQualityData?.aqi ?? null,
                    mainPollutant: airQualityData?.mainPollutant ?? null,
                    description: airQualityData?.description ?? null,
                    source: airQualityData?.source ?? 'Offline',
                    sourceUrl: airQualityData?.sourceUrl ?? null,
                    extraLinks: airQualityData?.extraLinks ?? []
                },
                earthquake: {
                    level: earthquakeLevel,
                    value: earthquakeData?.magnitude ?? null,
                    unit: 'M',
                    thresholds: THRESHOLDS.earthquake,
                    distanceKm: earthquakeData?.distanceKm ?? null,
                    depthKm: earthquakeData?.depthKm ?? null,
                    time: earthquakeData?.time ?? null,
                    eventCount: earthquakeData?.eventCount ?? 0,
                    source: earthquakeData?.source ?? 'Offline',
                    sourceUrl: 'https://www.emsc-csem.org/Earthquake_information/'
                },
                atAlert: {
                    level: atAlertLevel,
                    value: atAlertData?.active ? atAlertData.count : 0,
                    unit: 'Warnungen',
                    title: atAlertData?.title ?? null,
                    description: atAlertData?.description ?? null,
                    // AT-Alert civil protection fields
                    alertLevel: atAlertData?.alertLevel ?? null,
                    expires: atAlertData?.expires ?? null,
                    sender: atAlertData?.sender ?? null,
                    // GeoSphere meteorological warning fields
                    warnType: atAlertData?.warnType ?? null,
                    warnLevel: atAlertData?.warnLevel ?? null,
                    isOrange: atAlertData?.isOrange ?? false,
                    meteoText: atAlertData?.meteoText ?? null,
                    recommendations: atAlertData?.recommendations ?? null,
                    alerts: atAlertData?.alerts ?? [],
                    source: atAlertData?.source ?? 'Offline',
                    // AT-Alert is always the primary link — covers ALL official alert types
                    sourceUrl: 'https://warnungen.at-alert.at/de',
                    extraLinks: atAlertData?.extraLinks ?? [],
                },
                pandemic: {
                    level: pandemicLevel,
                    value: pandemicData?.active ? 1 : 0,
                    unit: 'Aktiv',
                    title: pandemicData?.title ?? null,
                    summary: pandemicData?.summary ?? null,
                    details: pandemicData?.details ?? [],
                    date: pandemicData?.date ?? null,
                    source: pandemicData?.source ?? 'Offline',
                    sourceUrl: 'https://viro.meduniwien.ac.at/forschung/virus-epidemiologie-2/ueberwachung-der-zirkulation-respiratorischer-viren-in-oesterreich/influenza-diagnostisches-influenza-netzwerk-oesterreich-dinoe/'
                },
                fire: {
                    level: fireLevel,
                    value: wbi,
                    unit: 'WBI',
                    thresholds: THRESHOLDS.fire,
                    hotspots: fireData?.activeHotspots ?? 0,
                    source: fireData?.source ?? 'Offline',
                    sourceUrl: 'https://firms.modaps.eosdis.nasa.gov/map/#d:24hrs;@16.4,48.2,12.0z',
                    extraLinks: [
                        { name: 'EFFIS Current Situation (Copernicus)', url: 'https://forest-fire.emergency.copernicus.eu/apps/effis.csv/?c=1000000,6200000&z=5&t=sentinel2' }
                    ]
                },
                space: {
                    level: spaceLevel,
                    value: spaceData?.level ?? 0,
                    unit: 'Scale',
                    thresholds: THRESHOLDS.space,
                    scales: spaceData?.scales ?? { g: 0, s: 0, r: 0 },
                    source: spaceData?.source ?? 'Offline',
                    sourceUrl: spaceData?.sourceUrl ?? 'https://www.spaceweather.gov/',
                    extraLinks: [
                        { name: 'ESA Space Weather Network', url: 'https://swe.ssa.esa.int/' }
                    ]
                },
                power: {
                    level: powerLevel,
                    value: powerData?.status ?? 0,
                    unit: 'Status',
                    thresholds: THRESHOLDS.power,
                    affectsDistrict2: powerData?.affectsDistrict2 ?? false,
                    message: powerData?.message ?? 'Unbekannt',
                    source: powerData?.source ?? 'Offline',
                    sourceUrl: powerData?.sourceUrl ?? 'https://www.wienernetze.at/stromversorgung',
                },
                weatherWidget: {
                    level: 'green',
                    forecast: forecastData,
                    source: 'Open-Meteo',
                    sourceUrl: 'https://open-meteo.com/',
                },
                pressure: {
                    level: pressureLevel,
                    value: pressureData?.value ?? null,
                    unit: 'hPa',
                    trend: pressureData?.trend ?? '→',
                    history: pressureData?.history ?? [],
                    humidity: weather?.humidity ?? null,
                    humHistory: windHumHistoryData?.humHistory ?? [],
                    source: pressureData?.source ?? 'Offline',
                    sourceUrl: pressureData?.sourceUrl ?? 'https://www.geosphere.at/'
                },
                blackout: {
                    level: blackoutLevel,
                    value: blackoutData?.value ?? 50.000,
                    unit: 'Hz',
                    thresholds: { yellow: '±100mHz', red: '±200mHz' },
                    message: blackoutData?.message ?? 'Normalbetrieb',
                    history: blackoutHistory,
                    source: blackoutData?.source ?? 'Offline',
                    sourceUrl: blackoutData?.sourceUrl ?? 'https://gridradar.net/de/netzfrequenz',
                },
                traffic: {
                    level: trafficLevel,
                    value: trafficData?.value ?? trafficData?.status ?? 1,
                    unit: trafficData?.unit ?? 'Status',
                    densityPct: trafficData?.densityPct ?? null,
                    corridors: trafficData?.corridors ?? null,
                    tomtomStatus: trafficData?.tomtomStatus ?? null,
                    wlDisruption: trafficData?.wlDisruption ?? null,
                    wlDisruptionDetail: trafficData?.wlDisruptionDetail ?? null,
                    message: trafficData?.message ?? 'Unbekannt',
                    source: trafficData?.source ?? 'Offline',
                    sourceUrl: trafficData?.sourceUrl ?? 'https://www.google.com/maps/@48.2032,16.4018,16z/data=!5m1!1e1',
                    extraLinks: trafficData?.extraLinks ?? []
                },
                winter: {
                    level: winterLevel,
                    value: winterMessage,
                    unit: '',
                    depthCm: Math.round((snowData?.value ?? 0) * 100),
                    thresholds: { yellow: 'Risk', red: 'Gefahr' },
                    source: 'GeoSphere (SNOWGRID & Rohdaten)',
                    sourceUrl: 'https://www.geosphere.at/',
                },
                uwz: {
                    level: uwzLevel,
                    // Summary text: prefer GeoSphere warning text, fall back to UWZ level text
                    value: geoWarnData?.warnings?.[0]?.text
                        ?? (severityRank[uwzData?.wien.level] >= severityRank[uwzData?.leopoldstadt.level]
                            ? (uwzData?.wien.text ?? 'Keine Warnung')
                            : (uwzData?.leopoldstadt.text ?? 'Keine Warnung')),
                    district: uwzData?.leopoldstadt.text ?? null,
                    city: uwzData?.wien.text ?? null,
                    // Structured GeoSphere warnings (primary source)
                    geoWarnings: geoWarnData?.warnings ?? [],
                    geoLocation: geoWarnData?.location ?? null,
                    warningCount: geoWarnData?.count ?? 0,
                    source: geoWarnData?.source ?? uwzData?.source ?? 'Offline',
                    sourceUrl: geoWarnData?.sourceUrl ?? uwzData?.sourceUrl ?? 'https://warnungen.zamg.at/',
                    extraLinks: [
                        { name: 'UWZ Unwetterzentrale', url: 'https://uwz.at/de/s/wien' },
                        { name: 'GeoSphere Warnkarte', url: 'https://warnungen.zamg.at/' }
                    ]
                },
                thunderstorm: {
                    level: thunderLevel,
                    value: thunderData?.message ?? 'Keine Zellen',
                    intensity: thunderData?.intensity ?? 0,
                    source: thunderData?.source ?? 'ZAMG',
                    sourceUrl: thunderData?.sourceUrl ?? 'https://warnungen.zamg.at/wsapp/de/gewitter/heute/',
                    extraLinks: thunderData?.extraLinks ?? []
                }
            },
            error: errors.length > 0 ? errors.join('; ') : null,
        };
    } catch (err) {
        console.error('Fetch failed:', err.message);
        return {
            fetchedAt: timestamp,
            overall: 'unknown',
            error: err.message,
            hazards: {},
        };
    }
}

// ── CLI entry point (for GitHub Actions) ─────────────────────────────────────
const isDirectRun = process.argv[1]?.endsWith('fetchData.js');
if (isDirectRun) {
    const status = await fetchAlertData();
    mkdirSync('public', { recursive: true });
    writeFileSync(OUTPUT_PATH, JSON.stringify(status, null, 2), 'utf-8');
    console.log(`[${status.fetchedAt}] ${OUTPUT_PATH} written → overall: ${status.overall}`);
}
