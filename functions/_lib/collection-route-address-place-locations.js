// Authoritative source: Vistos ContractRow.PickupAddressRuian, persisted as addressPlaceRaw.
// A matched address point is not a physically verified container or truck entrance.
const TABLE = "collection_route_address_place_locations";
const TTL = 30 * 24 * 60 * 60 * 1000;
const RETRY = 15 * 60 * 1000;
const text = value => String(value ?? "").trim();
const addressKey = value => text(value).normalize("NFC").replace(/\s+/g, " ").toLocaleLowerCase("cs");
const words = value => text(value).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().match(/[a-z]+/g) || [];

export function ruianAddressPlaceQuery(address) {
  const postal = text(address).match(/(?:PSČ\s*)?(\d{3}\s?\d{2})\s*$/i);
  if (!postal) return null;
  const withoutPostal = text(address).slice(0, postal.index).replace(/[,\s]+$/, "");
  const house = withoutPostal.match(/\b(\d+)(?:\/(\d+)([a-z]?))?\s*$/i);
  if (!house) return null;
  const parts = [`psc=${Number(postal[1].replace(/\s/g, ""))}`, `cislodomovni=${Number(house[1])}`, "platido IS NULL"];
  if (house[2]) {
    parts.push(`cisloorientacni=${Number(house[2])}`);
    parts.push(house[3] ? `LOWER(cisloorientacnipismeno)='${house[3].toLowerCase()}'`
      : "(cisloorientacnipismeno IS NULL OR cisloorientacnipismeno='')");
  }
  const url = new URL("https://ags.cuzk.gov.cz/arcgis/rest/services/RUIAN/MapServer/1/query");
  url.searchParams.set("where", parts.join(" AND "));
  url.searchParams.set("outFields", "kod,adresa,nespravny,platido");
  url.searchParams.set("outSR", "4326");
  url.searchParams.set("returnGeometry", "true");
  url.searchParams.set("resultRecordCount", "50");
  url.searchParams.set("f", "json");
  return url;
}

export function matchedRuianAddressPlace(address, payload = {}) {
  if (payload.exceededTransferLimit || payload.error) return null;
  const required = new Set(words(text(address).replace(/PSČ/gi, "")));
  const numbers = value => text(value).toLowerCase().replace(/\b(\d{3})\s+(\d{2})\b/g, "$1$2").match(/\d+[a-z]?/g) || [];
  const requiredNumbers = new Set(numbers(address));
  const matches = (payload.features || []).filter(feature => {
    const a = feature.attributes || {};
    const found = new Set(words(a.adresa));
    const foundNumbers = new Set(numbers(a.adresa));
    return a.kod && a.platido == null && !["1", "A", "TRUE", "Y"].includes(text(a.nespravny).toUpperCase())
      && [...required].every(word => found.has(word))
      && [...requiredNumbers].every(number => foundNumbers.has(number))
      && Number.isFinite(feature.geometry?.y) && feature.geometry.y >= 48 && feature.geometry.y <= 52
      && Number.isFinite(feature.geometry?.x) && feature.geometry.x >= 12 && feature.geometry.x <= 19;
  });
  if (matches.length !== 1) return null;
  const m = matches[0];
  return { id: `ruian:${m.attributes.kod}`, position: { lat: m.geometry.y, lng: m.geometry.x }, address: { label: m.attributes.adresa } };
}

export function matchedAddressPlace(items = []) {
  const matches = items.filter(item => text(item.id) && item.resultType === "houseNumber"
    && ["PA", "MPA"].includes(item.houseNumberType)
    && item.address?.countryCode === "CZE"
    && Number(item.scoring?.queryScore) >= 0.9
    && Number(item.scoring?.fieldScore?.houseNumber) === 1
    && Number(item.scoring?.fieldScore?.city) >= 0.9
    && ((item.scoring?.fieldScore?.streets || []).some(score => Number(score) >= 0.9)
      || (!text(item.address?.street) && !item.scoring?.fieldScore?.streets))
    && Number.isFinite(item.position?.lat) && item.position.lat >= 48 && item.position.lat <= 52
    && Number.isFinite(item.position?.lng) && item.position.lng >= 12 && item.position.lng <= 19);
  const unique = new Map(matches.map(item => [item.id, item]));
  return unique.size === 1 ? [...unique.values()][0] : null;
}

export async function collectionRouteAddressPlaceLocations(env, db, stops) {
  const addresses = new Map();
  for (const stop of stops) {
    const address = text(stop.sourceSummary?.addressPlaceRaw);
    if (address) addresses.set(addressKey(address), address);
  }
  const cached = new Map();
  const keys = [...addresses.keys()];
  try {
    for (let offset = 0; offset < keys.length; offset += 80) {
      const part = keys.slice(offset, offset + 80);
      const r = await db.prepare(`SELECT * FROM ${TABLE} WHERE address_key IN (${part.map(() => "?").join(",")})`).bind(...part).all();
      for (const row of r.results || []) cached.set(row.address_key, row);
    }
  } catch (error) {
    if (!/no such table/i.test(text(error?.message))) throw error;
    // Never invent a point from the station name or a different loading address.
  }
  const now = Date.now();
  const pending = keys.filter(key => {
    const c = cached.get(key);
    return !c || now - Date.parse(c.updated_at) > (c.status === "matched" ? TTL : RETRY);
  }).slice(0, 8);
  const updates = [];
  const fetchImpl = env.__HERE_GEOCODING_FETCH || fetch;
  if (text(env.HERE_MAPS_API_KEY)) {
    for (let offset = 0; offset < pending.length; offset += 4) {
      await Promise.all(pending.slice(offset, offset + 4).map(async key => {
        const address = addresses.get(key);
        const url = new URL("https://geocode.search.hereapi.com/v1/geocode");
        url.searchParams.set("apiKey", env.HERE_MAPS_API_KEY);
        url.searchParams.set("q", address);
        url.searchParams.set("in", "countryCode:CZE");
        url.searchParams.set("lang", "cs-CZ");
        url.searchParams.set("limit", "2");
        let item = null;
        let status = "unresolved";
        try {
          const response = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(6000) });
          if (response.ok) item = matchedAddressPlace((await response.json()).items || []);
          else status = `provider-${response.status}`;
        } catch { status = "provider-unavailable"; }
        if (!item) {
          const ruianUrl = ruianAddressPlaceQuery(address);
          if (ruianUrl) {
            try {
              const response = await fetchImpl(ruianUrl.toString(), { signal: AbortSignal.timeout(6000) });
              if (response.ok) item = matchedRuianAddressPlace(address, await response.json());
            } catch { /* An unresolved address stays unresolved, never an approximate substitute. */ }
          }
        }
        const value = {
          address_key: key, source_address: address, status: item ? "matched" : status,
          latitude: item?.position?.lat ?? null, longitude: item?.position?.lng ?? null,
          provider_id: item?.id || "", matched_address: item?.address?.label || "",
          updated_at: new Date().toISOString()
        };
        cached.set(key, value);
        updates.push(db.prepare(`INSERT INTO ${TABLE}
          (address_key,source_address,status,latitude,longitude,provider_id,matched_address,updated_at)
          VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(address_key) DO UPDATE SET
          source_address=excluded.source_address,status=excluded.status,latitude=excluded.latitude,
          longitude=excluded.longitude,provider_id=excluded.provider_id,
          matched_address=excluded.matched_address,updated_at=excluded.updated_at`)
          .bind(key,address,value.status,value.latitude,value.longitude,value.provider_id,value.matched_address,value.updated_at));
      }));
    }
  }
  if (updates.length) await db.batch(updates);
  return stops.map(stop => {
    const address = text(stop.sourceSummary?.addressPlaceRaw);
    const row = cached.get(addressKey(address));
    const matched = row?.status === "matched" && Date.now() - Date.parse(row.updated_at) <= TTL;
    return { ...stop, addressText: address, sourceSummary: { ...stop.sourceSummary,
      latitude: matched ? row.latitude : null, longitude: matched ? row.longitude : null,
      locationSource: "ContractRow.PickupAddressRuian",
      locationQuality: matched ? (text(row.provider_id).startsWith("ruian:") ? "ruian-address-match" : "here-address-match") : "address-location-unresolved",
      locationProviderId: matched ? row.provider_id : ""
    } };
  });
}
