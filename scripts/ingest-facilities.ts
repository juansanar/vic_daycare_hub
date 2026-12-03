/**
 * Ingest script: fetches licensed child care facilities from the BC ArcGIS REST API,
 * filters to Victoria + Westshore + Peninsula, assigns CRD municipalities via postal code,
 * merges $10/day flags, and writes data/facilities.json + data/meta.json.
 *
 * Run with: npm run ingest
 */

import { writeFileSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cleanIslandHealthUnicode,
  extractStreetNumber,
  islandHealthNamesMatch,
  normalizeIslandHealthName,
  normalizeStreetAddress,
} from "./lib/island-health-names.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, "../data");

const API_BASE =
  "https://delivery.maps.gov.bc.ca/arcgis/rest/services/mpcm/bcgwpub/MapServer/700/query";

const LOCALITIES = [
  "victoria",
  "saanich",
  "oak bay",
  "esquimalt",
  "view royal",
  "langford",
  "colwood",
  "metchosin",
  "highlands",
  "sooke",
  "saanichton",
  "sidney",
  "north saanich",
  "central saanich",
  "brentwood bay",
];

// Maps Forward Sortation Area (first 3 chars of postal code) to CRD municipality.
// Source: Canada Post FSA boundaries for Greater Victoria.
const FSA_TO_MUNICIPALITY: Record<string, string> = {
  V8V: "Victoria",
  V8W: "Victoria",
  V8T: "Victoria",
  V8R: "Oak Bay",
  V8S: "Oak Bay",
  V8P: "Saanich",
  V8N: "Saanich",
  V8X: "Saanich",
  V8Z: "Saanich",
  V8Y: "Saanich",
  V9A: "View Royal",
  V9B: "Langford",
  V9C: "Colwood",
  V9E: "Sooke",
  V8M: "Central Saanich",
  V8L: "Sidney",
};

// Fallback by locality name when postal code doesn't resolve
const LOCALITY_TO_MUNICIPALITY: Record<string, string> = {
  victoria: "Victoria",
  saanich: "Saanich",
  "oak bay": "Oak Bay",
  esquimalt: "Esquimalt",
  "view royal": "View Royal",
  langford: "Langford",
  colwood: "Colwood",
  metchosin: "Metchosin",
  highlands: "Highlands",
  sooke: "Sooke",
  saanichton: "Central Saanich",
  sidney: "Sidney",
  "north saanich": "North Saanich",
  "central saanich": "Central Saanich",
  "brentwood bay": "Central Saanich",
};

type CRDRegion = "core" | "westshore" | "peninsula" | "other";

const MUNICIPALITY_TO_REGION: Record<string, CRDRegion> = {
  Victoria: "core",
  Saanich: "core",
  "Oak Bay": "core",
  Esquimalt: "core",
  "View Royal": "core",
  Langford: "westshore",
  Colwood: "westshore",
  Metchosin: "westshore",
  Highlands: "westshore",
  Sooke: "westshore",
  Sidney: "peninsula",
  "North Saanich": "peninsula",
  "Central Saanich": "peninsula",
};

interface RawFeature {
  attributes: Record<string, string | number | null>;
}

interface ApiResponse {
  features: RawFeature[];
  exceededTransferLimit?: boolean;
}

async function fetchAllFeatures(): Promise<RawFeature[]> {
  const allFeatures: RawFeature[] = [];
  let offset = 0;
  const PAGE_SIZE = 1000;

  const localityFilter = LOCALITIES.map(
    (l) => `UPPER(LOCALITY) = '${l.toUpperCase()}'`,
  ).join(" OR ");

  const where = `(${localityFilter})`;

  while (true) {
    const params = new URLSearchParams({
      where,
      outFields: "*",
      f: "json",
      resultOffset: String(offset),
      resultRecordCount: String(PAGE_SIZE),
    });

    const url = `${API_BASE}?${params}`;
    console.log(`Fetching offset=${offset}...`);

    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`API responded ${res.status}: ${res.statusText}`);
    }

    const data: ApiResponse = await res.json();
    allFeatures.push(...data.features);
    console.log(`  Got ${data.features.length} features (total: ${allFeatures.length})`);

    if (!data.exceededTransferLimit || data.features.length < PAGE_SIZE) {
      break;
    }
    offset += PAGE_SIZE;
  }

  return allFeatures;
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function getMunicipality(locality: string, postalCode: string, address: string): string {
  const localLower = locality.toLowerCase().trim();
  const addrLower = address.toLowerCase().trim();

  // Explicit check for Metchosin based on street address keywords
  if (
    addrLower.includes("william head rd") ||
    addrLower.includes("rocky point rd") ||
    addrLower.includes("kangaroo rd") ||
    addrLower.includes("albert head rd") ||
    addrLower.includes("duke rd") ||
    (addrLower.includes("metchosin rd") && !addrLower.includes("3325 metchosin") && !addrLower.includes("3424 metchosin")) ||
    (addrLower.includes("happy valley rd") && (addrLower.includes("3650 happy valley") || addrLower.includes("4116 happy valley") || addrLower.includes("4495 happy valley")))
  ) {
    return "Metchosin";
  }

  // Explicit check for Highlands based on street address keywords
  if (
    addrLower.includes("highland rd") ||
    addrLower.includes("munns rd") ||
    addrLower.includes("caleb pike rd") ||
    addrLower.includes("lost lake rd") ||
    addrLower.includes("ross durrance rd") ||
    (addrLower.includes("millstream rd") && (() => {
      const numMatch = addrLower.match(/^(\d+)/);
      const num = numMatch ? parseInt(numMatch[1], 10) : 0;
      return num >= 1900;
    })())
  ) {
    return "Highlands";
  }

  if (localLower !== "victoria" && LOCALITY_TO_MUNICIPALITY[localLower]) {
    return LOCALITY_TO_MUNICIPALITY[localLower];
  }
  const fsa = postalCode.replace(/\s/g, "").slice(0, 3).toUpperCase();
  
  if (fsa === "V9A") {
    const addrLower = address.toLowerCase().trim();
    const numMatch = addrLower.match(/^(\d+)/);
    const streetNumber = numMatch ? parseInt(numMatch[1], 10) : 0;

    if (addrLower.includes("tillicum") || addrLower.includes("albina") || addrLower.includes("adelaide") || addrLower.includes("earl grey") || addrLower.includes("obed") || addrLower.includes("dunkirk")) {
      return "Saanich";
    }
    if (addrLower.includes("admirals")) {
      if (streetNumber >= 2000) return "Saanich";
      if (streetNumber >= 1000) return "View Royal";
      return "Esquimalt";
    }
    if (addrLower.includes("craigflower")) {
      if (streetNumber >= 800) return "Esquimalt";
      return "Victoria";
    }
    if (addrLower.includes("dominion")) {
      if (streetNumber >= 1000) return "Victoria";
      return "Esquimalt";
    }
    if (addrLower.includes("wilson") || addrLower.includes("russell") || addrLower.includes("skinner") || addrLower.includes("front") || addrLower.includes("sherk")) {
      return "Victoria";
    }
    if (addrLower.includes("galiano")) {
      return "Colwood";
    }
    if (addrLower.includes("aldersmith")) {
      return "View Royal";
    }
    if (
      addrLower.includes("juno") ||
      addrLower.includes("fraser") ||
      addrLower.includes("head") ||
      addrLower.includes("lampson") ||
      addrLower.includes("mcnaughton") ||
      addrLower.includes("phoenix") ||
      addrLower.includes("joffre") ||
      addrLower.includes("colville") ||
      addrLower.includes("constance") ||
      addrLower.includes("wychbury") ||
      addrLower.includes("dellwood") ||
      addrLower.includes("rockcrest")
    ) {
      return "Esquimalt";
    }
  }

  if (FSA_TO_MUNICIPALITY[fsa]) return FSA_TO_MUNICIPALITY[fsa];
  return LOCALITY_TO_MUNICIPALITY[localLower] || locality || "Unknown";
}

function getRegion(municipality: string): CRDRegion {
  return MUNICIPALITY_TO_REGION[municipality] ?? "other";
}

function getAgeGroups(a: Record<string, string | number | null>): string[] {
  const groups: string[] = [];
  if (a.SRVC_UNDER36_IND === "Y") groups.push("under36");
  if (a.SRVC_30MOS_5YRS_IND === "Y") groups.push("preschool30to5");
  if (a.SRVC_LICPRE_IND === "Y") groups.push("licensedPreschool");
  if (a.SRVC_OOS_KINDER_IND === "Y") groups.push("kindergarten");
  if (a.SRVC_OOS_GR1_AGE12_IND === "Y") groups.push("schoolAge");

  if (groups.length > 0) return groups;

  const desc = String(a.DESC_PROGRAMS_PROVIDED ?? "");
  if (!desc || desc === "None") return groups;

  const lower = desc.toLowerCase();
  if (lower.includes("under 36")) groups.push("under36");
  if (lower.includes("3 years to kindergarten") || lower.includes("30 months"))
    groups.push("preschool30to5");
  if (lower.includes("licensed preschool")) groups.push("licensedPreschool");
  if (lower.includes("kindergarten")) groups.push("kindergarten");
  if (lower.includes("grade 1") || lower.includes("age 12"))
    groups.push("schoolAge");

  return groups;
}

interface Facility {
  id: string;
  name: string;
  address: string;
  locality: string;
  postalCode: string;
  municipality: string;
  region: CRDRegion;
  lat: number;
  lng: number;
  phone: string;
  email: string;
  website: string;
  serviceType: string;
  ageGroups: string[];
  vacancyInd: string;
  vacancyForLicense: string;
  vacancyLastUpdated: string;
  isTenDollarDay: boolean;
  isCcfri: boolean;
  vacancyUnder36: boolean;
  vacancy30mos5yrs: boolean;
  vacancyLicpre: boolean;
  vacancyOosGr1Age12: boolean;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function geocodeBCAddress(
  address: string,
  locality: string,
): Promise<{ lat: number; lng: number } | null> {
  try {
    const query = encodeURIComponent(`${address}, ${locality || "Victoria"}, BC`);
    const url = `https://geocoder.api.gov.bc.ca/addresses.json?addressString=${query}&maxResults=1&outputSRS=4326`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    const coords = data?.features?.[0]?.geometry?.coordinates;
    if (Array.isArray(coords) && coords.length >= 2) {
      const [lng, lat] = coords;
      if (typeof lat === "number" && typeof lng === "number" && lat !== 0 && lng !== 0) {
        return { lat, lng };
      }
    }
  } catch (err) {
    console.warn(`  Geocoding failed for "${address}, ${locality}":`, err);
  }
  return null;
}

async function main() {
  console.log("Loading existing facilities for ID preservation...");
  let existingFacilities: any[] = [];
  try {
    existingFacilities = JSON.parse(
      readFileSync(resolve(DATA_DIR, "facilities.json"), "utf-8"),
    );
  } catch (err) {
    console.log("No existing facilities.json found to preserve IDs from.");
  }

  let existingIhFacilities: any[] = [];
  try {
    existingIhFacilities = JSON.parse(
      readFileSync(resolve(DATA_DIR, "island-health-facilities.json"), "utf-8"),
    );
  } catch {
    // Optional file
  }

  const existingCoordsById = new Map<string, { lat: number; lng: number }>();
  for (const f of [...existingFacilities, ...existingIhFacilities]) {
    if (
      f?.id &&
      typeof f.lat === "number" &&
      typeof f.lng === "number" &&
      f.lat !== 0 &&
      f.lng !== 0 &&
      !existingCoordsById.has(f.id)
    ) {
      existingCoordsById.set(f.id, { lat: f.lat, lng: f.lng });
    }
  }

  const exactKeyToId = new Map<string, string>();
  const cleanNameToCandidates = new Map<
    string,
    Array<{ id: string; name: string; address: string }>
  >();
  const usedIds = new Set<string>();

  for (const f of existingFacilities) {
    const normName = normalize(f.name);
    const normAddr = normalize(f.address);
    const cleanName = normalizeIslandHealthName(f.name);
    const normStreetAddr = normalizeStreetAddress(f.address, false);

    exactKeyToId.set(`${normName}|${normAddr}`, f.id);
    if (cleanName && normStreetAddr) {
      const cleanKey = `${cleanName}|${normStreetAddr}`;
      if (!exactKeyToId.has(cleanKey)) {
        exactKeyToId.set(cleanKey, f.id);
      }
    }

    if (cleanName) {
      const list = cleanNameToCandidates.get(cleanName) ?? [];
      list.push({ id: f.id, name: f.name, address: f.address });
      cleanNameToCandidates.set(cleanName, list);
    }

    usedIds.add(f.id);
  }

  console.log("Loading $10/day centres list...");
  const tenDollarRaw = JSON.parse(
    readFileSync(resolve(DATA_DIR, "ten-dollar-centres.json"), "utf-8"),
  );
  const tenDollarNames: string[] = tenDollarRaw.names;
  const tenDollarOverrides: Record<string, boolean> =
    tenDollarRaw.overrides ?? {};
  const normalizedTenDollar = new Set(tenDollarNames.map(normalize));

  console.log("Loading website overrides...");
  let websiteOverrides: Record<string, string> = {};
  try {
    websiteOverrides = JSON.parse(
      readFileSync(resolve(DATA_DIR, "website-overrides.json"), "utf-8"),
    );
  } catch {
    // Fallback to empty if file not present or unparseable
  }

  console.log("Fetching facilities from BC ArcGIS API...");
  let features: RawFeature[];
  try {
    features = await fetchAllFeatures();
  } catch (err) {
    console.error("Failed to fetch from API:", err);
    console.log("Keeping existing facilities.json as fallback.");
    return;
  }

function slugify(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function generateDeterministicId(
  name: string,
  address: string,
  facilityIdAttr: string,
  usedIds: Set<string>,
): string {
  if (facilityIdAttr && !usedIds.has(facilityIdAttr)) {
    return facilityIdAttr;
  }
  let base = slugify(name);
  if (!base) base = "facility";
  let candidate = base;
  if (usedIds.has(candidate)) {
    const addrSlug = slugify(address);
    if (addrSlug) {
      candidate = `${base}-${addrSlug}`;
    }
  }
  let index = 2;
  let finalId = candidate;
  while (usedIds.has(finalId)) {
    finalId = `${candidate}-${index}`;
    index++;
  }
  return finalId;
}

  console.log(`Processing ${features.length} features...`);

  const assignedIds = new Set<string>();
  const resolvedIds: Array<string | undefined> = new Array(features.length);

  // Pass 1: exact name + address match (prevents cross-location name collisions)
  for (let i = 0; i < features.length; i++) {
    const a = features[i].attributes;
    const name = String(a.OCCUPANT_NAME ?? "");
    const address = String(a.STREET_ADDRESS ?? "");

    const normName = normalize(name);
    const normAddr = normalize(address);
    const cleanName = normalizeIslandHealthName(name);
    const normStreetAddr = normalizeStreetAddress(address, false);

    const candidateId =
      exactKeyToId.get(`${normName}|${normAddr}`) ??
      (cleanName && normStreetAddr
        ? exactKeyToId.get(`${cleanName}|${normStreetAddr}`)
        : undefined);

    if (candidateId && !assignedIds.has(candidateId)) {
      resolvedIds[i] = candidateId;
      assignedIds.add(candidateId);
    }
  }

  const STOP_WORDS = new Set([
    "child",
    "care",
    "childcare",
    "daycare",
    "centre",
    "center",
    "school",
    "preschool",
    "early",
    "learning",
    "incorporated",
    "society",
    "victoria",
    "saanich",
    "island",
  ]);

  const distinctiveWords = (s: string): string[] =>
    cleanIslandHealthUnicode(s)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));

  // Pass 2: clean name match, street-root + related name match, or new deterministic ID
  for (let i = 0; i < features.length; i++) {
    if (resolvedIds[i]) continue;

    const a = features[i].attributes;
    const name = String(a.OCCUPANT_NAME ?? "");
    const address = String(a.STREET_ADDRESS ?? "");
    const cleanName = normalizeIslandHealthName(name);
    const fNum = extractStreetNumber(address);

    let id: string | undefined;

    // 2a. Clean name match against unassigned existing facilities
    if (cleanName) {
      const nameCandidates = (cleanNameToCandidates.get(cleanName) ?? []).filter(
        (c) => !assignedIds.has(c.id),
      );
      const numMatches = fNum
        ? nameCandidates.filter((c) => extractStreetNumber(c.address) === fNum)
        : [];
      if (numMatches.length === 1) {
        id = numMatches[0].id;
      } else if (nameCandidates.length === 1) {
        const cNum = extractStreetNumber(nameCandidates[0].address);
        if (!fNum || !cNum || fNum === cNum) {
          id = nameCandidates[0].id;
        }
      }
    }

    // 2b. Same street number + street root + related name (handles minor renames/spelling tweaks)
    if (!id && fNum) {
      const fStreetRoot = normalizeStreetAddress(address, true);
      const fWords = distinctiveWords(name);
      const addrMatches = existingFacilities.filter((c) => {
        if (assignedIds.has(c.id)) return false;
        if (extractStreetNumber(c.address) !== fNum) return false;
        const cStreetRoot = normalizeStreetAddress(c.address, true);
        if (!fStreetRoot || !cStreetRoot) return false;
        const streetsAligned =
          fStreetRoot === cStreetRoot ||
          fStreetRoot.startsWith(cStreetRoot) ||
          cStreetRoot.startsWith(fStreetRoot);
        if (!streetsAligned) return false;
        if (islandHealthNamesMatch(name, c.name)) return true;
        const cNameLower = cleanIslandHealthUnicode(c.name).toLowerCase();
        return fWords.some((w) => cNameLower.includes(w));
      });
      if (addrMatches.length === 1) {
        id = addrMatches[0].id;
      }
    }

    // 2c. Fallback to deterministic new ID
    if (!id) {
      const facilityIdAttr = String(a.FACILITY_ID ?? "");
      id = generateDeterministicId(name, address, facilityIdAttr, usedIds);
      console.log(`Assigned new deterministic ID "${id}" to facility: ${name}`);
    }

    resolvedIds[i] = id;
    assignedIds.add(id);
    usedIds.add(id);
  }

  const facilities: Facility[] = [];
  for (let i = 0; i < features.length; i++) {
    const a = features[i].attributes;
    const name = String(a.OCCUPANT_NAME ?? "");
    const address = String(a.STREET_ADDRESS ?? "");
    const id = resolvedIds[i]!;
    const locality = String(a.LOCALITY ?? "");
    const postalCode = String(a.POSTAL_CODE ?? "");

    let lat = Number(a.LATITUDE) || 0;
    let lng = Number(a.LONGITUDE) || 0;
    if (lat === 0 || lng === 0) {
      const preservedCoords = existingCoordsById.get(id);
      if (preservedCoords) {
        lat = preservedCoords.lat;
        lng = preservedCoords.lng;
        console.log(
          `Preserved existing coordinates (${lat}, ${lng}) for "${name}" [${id}] (ArcGIS had null/0)`,
        );
      } else {
        const geocoded = await geocodeBCAddress(address, locality);
        await sleep(150);
        if (geocoded) {
          lat = geocoded.lat;
          lng = geocoded.lng;
          console.log(
            `Geocoded missing ArcGIS coordinates (${lat}, ${lng}) for "${name}" [${id}]`,
          );
        }
      }
    }

    let isTenDollarDay = false;
    if (tenDollarOverrides[id] !== undefined) {
      isTenDollarDay = tenDollarOverrides[id];
    } else {
      isTenDollarDay = normalizedTenDollar.has(normalize(name));
    }

    const municipality = getMunicipality(locality, postalCode, address);
    const region = getRegion(municipality);

    facilities.push({
      id,
      name,
      address,
      locality,
      postalCode,
      municipality,
      region,
      lat,
      lng,
      phone: String(a.CONTACT_PHONE ?? ""),
      email: String(a.CONTACT_EMAIL ?? ""),
      website: websiteOverrides[id] || String(a.WEBSITE_URL ?? ""),
      serviceType: String(a.SERVICE_TYPE_DESC ?? ""),
      ageGroups: getAgeGroups(a),
      vacancyInd: String(a.VACANCY_IND ?? ""),
      vacancyForLicense: String(a.VACANCY_FOR_LICENSE ?? ""),
      vacancyLastUpdated: String(a.VACANCY_LAST_UPDATE_DATE ?? ""),
      isTenDollarDay,
      isCcfri: a.IS_CCFRI_AUTH_IND === "Y",
      vacancyUnder36: a.VACANCY_SRVC_UNDER36_IND === "Y",
      vacancy30mos5yrs: a.VACANCY_SRVC_30MOS_5YRS_IND === "Y",
      vacancyLicpre: a.VACANCY_SRVC_LICPRE_IND === "Y",
      vacancyOosGr1Age12: a.VACANCY_SRVC_OOS_GR1_AGE12_IND === "Y",
    });
  }

  const uniqueFacilities = Array.from(
    new Map(facilities.map((f) => [f.id, f])).values(),
  );

  try {
    const customPath = resolve(DATA_DIR, "custom-facilities.json");
    const customRaw = JSON.parse(readFileSync(customPath, "utf-8"));
    console.log(`Merging ${customRaw.length} custom facilities...`);
    for (const cf of customRaw) {
      if (!uniqueFacilities.some((uf) => uf.id === cf.id)) {
        uniqueFacilities.push(cf);
      }
    }
  } catch (err) {
    console.log("No custom-facilities.json found or failed to read.");
  }

  try {
    const ihPath = resolve(DATA_DIR, "island-health-facilities.json");
    const ihRaw = JSON.parse(readFileSync(ihPath, "utf-8"));
    console.log(`Merging ${ihRaw.length} Island Health discovered facilities...`);
    for (const ihf of ihRaw) {
      const normIhfName = normalize(ihf.name);
      const normIhfAddr = normalize(ihf.address);
      const alreadyExists = uniqueFacilities.some(
        (uf) =>
          uf.id === ihf.id ||
          (normalize(uf.name) === normIhfName && normalize(uf.address) === normIhfAddr),
      );
      if (!alreadyExists) {
        uniqueFacilities.push(ihf);
      }
    }
  } catch {
    // Optional file created by scrape-inspections
  }

  uniqueFacilities.sort((a, b) => a.name.localeCompare(b.name));

  // Print municipality breakdown
  const muniCounts: Record<string, number> = {};
  uniqueFacilities.forEach((f) => {
    muniCounts[f.municipality] = (muniCounts[f.municipality] || 0) + 1;
  });
  console.log("\nMunicipality breakdown:");
  Object.entries(muniCounts)
    .sort((a, b) => b[1] - a[1])
    .forEach(([k, v]) => console.log(`  ${k}: ${v}`));

  const facilitiesPath = resolve(DATA_DIR, "facilities.json");
  const metaPath = resolve(DATA_DIR, "meta.json");

  let prevFacilitiesContent = "";
  try {
    prevFacilitiesContent = readFileSync(facilitiesPath, "utf-8");
  } catch {
    // No previous file
  }

  const nextFacilitiesContent = JSON.stringify(uniqueFacilities, null, 2);
  writeFileSync(facilitiesPath, nextFacilitiesContent);

  if (prevFacilitiesContent !== nextFacilitiesContent) {
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          lastUpdated: new Date().toISOString(),
          count: uniqueFacilities.length,
        },
        null,
        2,
      ),
    );
    console.log(`  Updated ${metaPath}`);
  } else {
    console.log(`  No changes to facilities.json; preserved existing ${metaPath}`);
  }

  console.log(`\nDone! Wrote ${uniqueFacilities.length} facilities.`);
  console.log(`  ${facilitiesPath}`);

  const tenDollarCount = uniqueFacilities.filter((f) => f.isTenDollarDay).length;
  console.log(`  $10/day flagged: ${tenDollarCount}`);
}

main();
