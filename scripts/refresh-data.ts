/**
 * Unified Island Health-first data refresh pipeline.
 *
 * Strategy:
 * 1. Query Island Health as the primary licensing source of truth for CRD child care facilities.
 * 2. Fetch BC ArcGIS as a non-destructive enrichment & supplemental feed (CCFRI, emails,
 *    official vacancy flags, and privacy-redacted in-home daycares hidden from Island Health search).
 * 3. Preserve canonical facility IDs (anchored by Island Health permitID UUID, then multi-pass
 *    name/address matching) and preserve prior enrichment/coordinates when BC ArcGIS drops fields.
 * 4. Fetch new/updated facility inspection histories and contraventions.
 * 5. Write data/facilities.json, data/inspections.json, and update data/meta.json on changes.
 *
 * Run with: npm run refresh-data
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fetchBCArcGISFacilities, type ArcGISFacility } from "./lib/bc-arcgis.ts";
import {
  geocodeBCAddress,
  getMunicipality,
  getRegion,
  resolveCRDMunicipality,
  type CRDRegion,
} from "./lib/crd-geography.ts";
import {
  FACILITY_PAGE_URL,
  discoverAllFacilities,
  fetchContraventions,
  fetchFacilityPage,
  formatPhone,
  logProxyModeIfEnabled,
  parseIslandHealthServiceTypes,
  sleep,
  sleepJitter,
  type APIFacility,
  type Contravention,
  type InspectionDetail,
  type InspectionRecord,
} from "./lib/island-health-api.ts";
import {
  cleanIslandHealthUnicode,
  extractStreetNumber,
  fixMojibake,
  islandHealthNamesMatch,
  normalizeIslandHealthName,
  normalizeStreetAddress,
} from "./lib/island-health-names.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, "../data");

interface OurFacility {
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

interface MatchedInspectionTarget {
  facilityId: string;
  permitID: string;
  apiLatestDate: string;
  serviceType: string;
  fromDiscovery: boolean;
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

function readJsonOrDefault<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(filePath, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function normalizeAlnum(s: string): string {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function distinctiveWords(s: string): string[] {
  return cleanIslandHealthUnicode(s)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOP_WORDS.has(w));
}

function slugify(s: string): string {
  return cleanIslandHealthUnicode(s)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function generateDeterministicId(
  name: string,
  address: string,
  usedIds: Set<string>,
  preferredId?: string,
): string {
  if (preferredId && !usedIds.has(preferredId)) {
    return preferredId;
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

function streetRootsAlign(addrA: string, addrB: string): boolean {
  const rootA = normalizeStreetAddress(addrA, true);
  const rootB = normalizeStreetAddress(addrB, true);
  if (!rootA || !rootB) return false;
  return rootA === rootB || rootA.startsWith(rootB) || rootB.startsWith(rootA);
}

/**
 * Match a collection of left records onto candidate right records across multiple
 * confidence passes without allowing two left records to claim the same right record.
 */
function matchRecordsByPasses<L, R>(
  leftItems: L[],
  rightItems: R[],
  getLeft: (item: L) => { name: string; address: string },
  getRight: (item: R) => { key: string; name: string; address: string },
  alreadyClaimedRightKeys?: Set<string>,
  allowStreetRootFallback = false,
): Array<R | undefined> {
  const claimed = new Set<string>(alreadyClaimedRightKeys);
  const results: Array<R | undefined> = new Array(leftItems.length);

  const exactKeyToRight = new Map<string, R>();
  const cleanNameToRights = new Map<string, R[]>();

  for (const r of rightItems) {
    const rf = getRight(r);
    if (claimed.has(rf.key)) continue;

    const exactRawKey = `${normalizeAlnum(rf.name)}|${normalizeAlnum(rf.address)}`;
    if (!exactKeyToRight.has(exactRawKey)) exactKeyToRight.set(exactRawKey, r);

    const cleanName = normalizeIslandHealthName(rf.name);
    const normStreet = normalizeStreetAddress(rf.address, false);
    if (cleanName && normStreet) {
      const cleanKey = `${cleanName}|${normStreet}`;
      if (!exactKeyToRight.has(cleanKey)) exactKeyToRight.set(cleanKey, r);
    }
    if (cleanName) {
      const list = cleanNameToRights.get(cleanName) ?? [];
      list.push(r);
      cleanNameToRights.set(cleanName, list);
    }
  }

  const claim = (idx: number, r: R) => {
    results[idx] = r;
    claimed.add(getRight(r).key);
  };

  // Pass 1: exact normalized name + exact address
  for (let i = 0; i < leftItems.length; i++) {
    const lf = getLeft(leftItems[i]);
    const cleanName = normalizeIslandHealthName(lf.name);
    const normStreet = normalizeStreetAddress(lf.address, false);
    const match =
      exactKeyToRight.get(`${normalizeAlnum(lf.name)}|${normalizeAlnum(lf.address)}`) ??
      (cleanName && normStreet
        ? exactKeyToRight.get(`${cleanName}|${normStreet}`)
        : undefined);
    if (match && !claimed.has(getRight(match).key)) {
      claim(i, match);
    }
  }

  // Pass 2: clean name + compatible street number
  for (let i = 0; i < leftItems.length; i++) {
    if (results[i]) continue;
    const lf = getLeft(leftItems[i]);
    const cleanName = normalizeIslandHealthName(lf.name);
    if (!cleanName) continue;
    const lNum = extractStreetNumber(lf.address);
    const candidates = (cleanNameToRights.get(cleanName) ?? []).filter(
      (r) => !claimed.has(getRight(r).key),
    );
    const numMatches = lNum
      ? candidates.filter((r) => extractStreetNumber(getRight(r).address) === lNum)
      : [];
    if (numMatches.length === 1) {
      claim(i, numMatches[0]);
    } else if (candidates.length === 1) {
      const rNum = extractStreetNumber(getRight(candidates[0]).address);
      if (!lNum || !rNum || lNum === rNum) {
        claim(i, candidates[0]);
      }
    }
  }

  // Pass 3: unique normalized street address (exact, then stripped suffix)
  for (const stripSuffix of [false, true]) {
    for (let i = 0; i < leftItems.length; i++) {
      if (results[i]) continue;
      const lf = getLeft(leftItems[i]);
      const lAddr = normalizeStreetAddress(lf.address, stripSuffix);
      if (!lAddr) continue;
      const candidates = rightItems.filter((r) => {
        const rf = getRight(r);
        return (
          !claimed.has(rf.key) &&
          normalizeStreetAddress(rf.address, stripSuffix) === lAddr
        );
      });
      if (candidates.length === 1) {
        claim(i, candidates[0]);
      }
    }
  }

  // Pass 4: prefix name match where street numbers do not conflict
  for (let i = 0; i < leftItems.length; i++) {
    if (results[i]) continue;
    const lf = getLeft(leftItems[i]);
    const lNum = extractStreetNumber(lf.address);
    const match = rightItems.find((r) => {
      const rf = getRight(r);
      if (claimed.has(rf.key)) return false;
      const rNum = extractStreetNumber(rf.address);
      if (lNum && rNum && lNum !== rNum) return false;
      return islandHealthNamesMatch(lf.name, rf.name);
    });
    if (match) {
      claim(i, match);
    }
  }

  // Pass 5: same street number (+ optional street-root check) + distinctive name word
  for (let i = 0; i < leftItems.length; i++) {
    if (results[i]) continue;
    const lf = getLeft(leftItems[i]);
    const lNum = extractStreetNumber(lf.address);
    if (!lNum) continue;
    const lWords = distinctiveWords(lf.name);
    if (lWords.length === 0) continue;

    const candidates = rightItems.filter((r) => {
      const rf = getRight(r);
      if (claimed.has(rf.key)) return false;
      if (extractStreetNumber(rf.address) !== lNum) return false;
      if (allowStreetRootFallback && !streetRootsAlign(lf.address, rf.address)) {
        return false;
      }
      const rNameLower = cleanIslandHealthUnicode(rf.name).toLowerCase();
      return lWords.some((w) => rNameLower.includes(w));
    });

    if (candidates.length === 1 || (!allowStreetRootFallback && candidates.length > 0)) {
      claim(i, candidates[0]);
    }
  }

  return results;
}

function mergeAgeGroups(primary: string[], extra?: string[]): string[] {
  const merged = new Set(primary);
  if (extra) {
    for (const g of extra) merged.add(g);
  }
  return Array.from(merged);
}

async function resolveCoordinates(
  id: string,
  address: string,
  locality: string,
  preferred: { lat?: number; lng?: number } | undefined,
  existingCoordsById: Map<string, { lat: number; lng: number }>,
  existingCoordsByAddr: Map<string, { lat: number; lng: number }>,
  preferExistingById: boolean,
): Promise<{ lat: number; lng: number } | null> {
  const validPreferred =
    preferred &&
    typeof preferred.lat === "number" &&
    typeof preferred.lng === "number" &&
    preferred.lat !== 0 &&
    preferred.lng !== 0
      ? { lat: preferred.lat, lng: preferred.lng }
      : null;

  const existingById = existingCoordsById.get(id) ?? null;

  if (preferExistingById && existingById) return existingById;
  if (validPreferred) return validPreferred;
  if (existingById) return existingById;

  const normAddr = normalizeStreetAddress(address, false);
  const byAddr = normAddr ? existingCoordsByAddr.get(normAddr) ?? null : null;
  if (byAddr) return byAddr;

  const geocoded = await geocodeBCAddress(address, locality);
  if (geocoded) {
    await sleep(150);
    return geocoded;
  }
  return null;
}

async function main() {
  logProxyModeIfEnabled();

  const facilitiesPath = resolve(DATA_DIR, "facilities.json");
  const inspectionsPath = resolve(DATA_DIR, "inspections.json");
  const metaPath = resolve(DATA_DIR, "meta.json");

  let prevFacilitiesRaw = "";
  let existingFacilities: OurFacility[] = [];
  try {
    prevFacilitiesRaw = readFileSync(facilitiesPath, "utf-8");
    existingFacilities = JSON.parse(prevFacilitiesRaw) as OurFacility[];
  } catch {
    console.log("No existing facilities.json found; starting fresh.");
  }

  let prevInspectionsRaw = "";
  let existingInspections: InspectionRecord[] = [];
  try {
    prevInspectionsRaw = readFileSync(inspectionsPath, "utf-8");
    existingInspections = JSON.parse(prevInspectionsRaw) as InspectionRecord[];
  } catch {
    /* no existing inspections */
  }

  const customFacilities = readJsonOrDefault<OurFacility[]>(
    resolve(DATA_DIR, "custom-facilities.json"),
    [],
  );
  const tenDollarRaw = readJsonOrDefault<{
    names?: string[];
    overrides?: Record<string, boolean>;
  }>(resolve(DATA_DIR, "ten-dollar-centres.json"), {});
  const tenDollarNames = new Set(
    (tenDollarRaw.names || []).map((n) => normalizeIslandHealthName(n)),
  );
  const tenDollarOverrides = tenDollarRaw.overrides ?? {};
  const websiteOverrides = readJsonOrDefault<Record<string, string>>(
    resolve(DATA_DIR, "website-overrides.json"),
    {},
  );

  const existingFacById = new Map(existingFacilities.map((f) => [f.id, f]));
  const customFacById = new Map(customFacilities.map((f) => [f.id, f]));
  const existingInspByFacId = new Map<string, InspectionRecord>();
  const existingInspByPermit = new Map<string, InspectionRecord>();
  const inspectionDetailCache = new Map<string, InspectionDetail>();

  for (const rec of existingInspections) {
    if (rec.facilityId) existingInspByFacId.set(rec.facilityId, rec);
    if (rec.permitID) existingInspByPermit.set(rec.permitID, rec);
    if (Array.isArray(rec.inspections)) {
      for (const insp of rec.inspections) {
        inspectionDetailCache.set(insp.id, insp);
      }
    }
  }

  const existingCoordsById = new Map<string, { lat: number; lng: number }>();
  const existingCoordsByAddr = new Map<string, { lat: number; lng: number }>();
  for (const f of [...existingFacilities, ...customFacilities]) {
    if (typeof f.lat === "number" && typeof f.lng === "number" && f.lat !== 0 && f.lng !== 0) {
      if (!existingCoordsById.has(f.id)) {
        existingCoordsById.set(f.id, { lat: f.lat, lng: f.lng });
      }
      const normAddr = normalizeStreetAddress(f.address, false);
      if (normAddr && !existingCoordsByAddr.has(normAddr)) {
        existingCoordsByAddr.set(normAddr, { lat: f.lat, lng: f.lng });
      }
    }
  }

  const targetFacilityId = process.argv
    .find((arg) => arg.startsWith("--facility="))
    ?.split("=")[1];
  const skipDiscovery =
    process.argv.includes("--skip-discovery") || targetFacilityId !== undefined;
  const forceRefresh = process.argv.includes("--force");
  const limitArg = process.argv.find((arg) => arg.startsWith("--limit="))?.split("=")[1];
  const limit = limitArg
    ? limitArg === "none" || limitArg === "0"
      ? Infinity
      : parseInt(limitArg, 10)
    : Infinity;

  const discovered: APIFacility[] = skipDiscovery ? [] : await discoverAllFacilities();
  if (!skipDiscovery && discovered.length === 0) {
    console.error(
      "[ERROR] Discovered 0 facilities from Island Health API (likely rate-limited or blocked with HTTP 403). Aborting to avoid marking stale data as fresh.",
    );
    process.exit(1);
  }

  const arcgisFeatures: ArcGISFacility[] = skipDiscovery
    ? []
    : await fetchBCArcGISFacilities();

  const facilities: OurFacility[] = [];
  const matchedTargets = new Map<string, MatchedInspectionTarget>();

  if (skipDiscovery) {
    facilities.push(...existingFacilities);
    for (const rec of existingInspections) {
      if (rec.permitID && rec.facilityId && existingFacById.has(rec.facilityId)) {
        matchedTargets.set(rec.facilityId, {
          facilityId: rec.facilityId,
          permitID: rec.permitID,
          apiLatestDate: "",
          serviceType: rec.serviceType || "",
          fromDiscovery: false,
        });
      }
    }
  } else {
    const usedIds = new Set<string>([
      ...existingFacilities.map((f) => f.id),
      ...customFacilities.map((f) => f.id),
    ]);
    const assignedIds = new Set<string>();
    const claimedPermits = new Set<string>();

    // 4a. Assign canonical facilityId to every discovered Island Health permit
    // Pass 1: UUID anchor from inspections.json
    const permitIdsResolved: Array<string | undefined> = new Array(discovered.length);
    for (let i = 0; i < discovered.length; i++) {
      const prevRec = existingInspByPermit.get(discovered[i].permitID);
      if (prevRec?.facilityId && !assignedIds.has(prevRec.facilityId)) {
        permitIdsResolved[i] = prevRec.facilityId;
        assignedIds.add(prevRec.facilityId);
      }
    }

    // Pass 2: match remaining Island Health permits against unassigned existing facilities
    const remainingPermitIndices: number[] = [];
    const remainingPermits: APIFacility[] = [];
    for (let i = 0; i < discovered.length; i++) {
      if (!permitIdsResolved[i]) {
        remainingPermitIndices.push(i);
        remainingPermits.push(discovered[i]);
      }
    }

    const matchedExistingForPermits = matchRecordsByPasses(
      remainingPermits,
      existingFacilities,
      (d) => ({
        name: fixMojibake(d.permitName || d.establishmentName),
        address: fixMojibake(d.addressLine1),
      }),
      (f) => ({ key: f.id, name: f.name, address: f.address }),
      assignedIds,
    );

    for (let k = 0; k < remainingPermitIndices.length; k++) {
      const origIdx = remainingPermitIndices[k];
      const disc = discovered[origIdx];
      const existingMatch = matchedExistingForPermits[k];
      const rawName = fixMojibake(disc.permitName || disc.establishmentName);
      const rawAddr = fixMojibake(disc.addressLine1);

      let id = existingMatch?.id;
      if (!id || assignedIds.has(id)) {
        id = generateDeterministicId(rawName, rawAddr, usedIds);
        console.log(`  + Assigned new ID "${id}" to Island Health permit "${rawName}"`);
      }
      permitIdsResolved[origIdx] = id;
      assignedIds.add(id);
      usedIds.add(id);
    }

    // 4b. Match BC ArcGIS rows onto existing IDs and onto discovered Island Health permits
    const arcgisExistingMatches = matchRecordsByPasses(
      arcgisFeatures,
      existingFacilities,
      (a) => ({ name: a.name, address: a.address }),
      (f) => ({ key: f.id, name: f.name, address: f.address }),
      undefined,
      true,
    );

    const permitById = new Map<string, number>();
    for (let i = 0; i < discovered.length; i++) {
      permitById.set(permitIdsResolved[i]!, i);
    }

    const arcgisByPermitIdx = new Map<number, ArcGISFacility>();
    const matchedArcgisIndices = new Set<number>();

    // First link ArcGIS rows whose resolved existing ID matches a discovered permit's ID
    for (let aIdx = 0; aIdx < arcgisFeatures.length; aIdx++) {
      const resolvedId = arcgisExistingMatches[aIdx]?.id;
      if (!resolvedId) continue;
      const pIdx = permitById.get(resolvedId);
      if (pIdx !== undefined && !arcgisByPermitIdx.has(pIdx)) {
        arcgisByPermitIdx.set(pIdx, arcgisFeatures[aIdx]);
        matchedArcgisIndices.add(aIdx);
      }
    }

    // Second pass for any remaining ArcGIS rows against unmatched Island Health permits
    const unmatchedArcgisIndices: number[] = [];
    const unmatchedArcgis: ArcGISFacility[] = [];
    for (let aIdx = 0; aIdx < arcgisFeatures.length; aIdx++) {
      if (!matchedArcgisIndices.has(aIdx)) {
        unmatchedArcgisIndices.push(aIdx);
        unmatchedArcgis.push(arcgisFeatures[aIdx]);
      }
    }

    const claimedPermitKeys = new Set<string>(
      Array.from(arcgisByPermitIdx.keys()).map((pIdx) => discovered[pIdx].permitID),
    );
    const arcgisToPermitFallback = matchRecordsByPasses(
      unmatchedArcgis,
      discovered,
      (a) => ({ name: a.name, address: a.address }),
      (d) => ({
        key: d.permitID,
        name: fixMojibake(d.permitName || d.establishmentName),
        address: fixMojibake(d.addressLine1),
      }),
      claimedPermitKeys,
    );

    const permitIdxByPermitId = new Map(
      discovered.map((d, idx) => [d.permitID, idx]),
    );
    for (let k = 0; k < unmatchedArcgisIndices.length; k++) {
      const matchedPermit = arcgisToPermitFallback[k];
      if (!matchedPermit) continue;
      const pIdx = permitIdxByPermitId.get(matchedPermit.permitID);
      if (pIdx !== undefined && !arcgisByPermitIdx.has(pIdx)) {
        const aIdx = unmatchedArcgisIndices[k];
        arcgisByPermitIdx.set(pIdx, arcgisFeatures[aIdx]);
        matchedArcgisIndices.add(aIdx);
      }
    }

    console.log(
      `\nMatched ${arcgisByPermitIdx.size} of ${discovered.length} Island Health permits to BC ArcGIS enrichment (${arcgisFeatures.length - matchedArcgisIndices.size} ArcGIS-only supplemental entries)`,
    );

    // 4c. Construct OurFacility for every discovered Island Health permit (Source of Truth)
    for (let i = 0; i < discovered.length; i++) {
      const disc = discovered[i];
      const id = permitIdsResolved[i]!;
      const arcgis = arcgisByPermitIdx.get(i);
      const existingFac = existingFacById.get(id);
      const customFac = customFacById.get(id);
      const existingInsp = existingInspByFacId.get(id);

      const rawIhName = fixMojibake(disc.permitName || disc.establishmentName);
      const name = rawIhName || customFac?.name || existingFac?.name || "";
      const address =
        fixMojibake(disc.addressLine1) ||
        arcgis?.address ||
        existingFac?.address ||
        customFac?.address ||
        "";

      if (!name || !address) {
        console.warn(
          `  [WARN] Skipping permit ${disc.permitID} (${id}) due to missing name or address.`,
        );
        continue;
      }

      const locality = (
        disc.city ||
        arcgis?.locality ||
        existingFac?.locality ||
        customFac?.locality ||
        "Victoria"
      ).trim();
      const postalCode = (
        disc.zip ||
        arcgis?.postalCode ||
        existingFac?.postalCode ||
        customFac?.postalCode ||
        ""
      ).trim();
      const municipality = resolveCRDMunicipality(
        locality,
        postalCode,
        address,
        disc.Municipality || "",
      );
      const region = getRegion(municipality);

      const coords = await resolveCoordinates(
        id,
        address,
        locality,
        arcgis ? { lat: arcgis.lat, lng: arcgis.lng } : undefined,
        existingCoordsById,
        existingCoordsByAddr,
        true,
      );
      if (!coords) {
        console.warn(
          `  [WARN] Could not geocode "${name}" at "${address}, ${locality}". Skipping facility creation.`,
        );
        continue;
      }

      const ihServiceRaw = disc.ServiceType || existingInsp?.serviceType || "";
      const ihParsed = parseIslandHealthServiceTypes(ihServiceRaw);
      const serviceType =
        ihServiceRaw.trim()
          ? ihParsed.serviceType
          : arcgis?.serviceType ||
            existingFac?.serviceType ||
            customFac?.serviceType ||
            ihParsed.serviceType;
      const ageGroups = mergeAgeGroups(
        ihParsed.ageGroups,
        arcgis?.ageGroups ?? existingFac?.ageGroups ?? customFac?.ageGroups,
      );

      const isTenDollarDay =
        tenDollarOverrides[id] !== undefined
          ? tenDollarOverrides[id]
          : Boolean(
              customFac?.isTenDollarDay ||
                tenDollarNames.has(normalizeIslandHealthName(name)) ||
                (arcgis?.name &&
                  tenDollarNames.has(normalizeIslandHealthName(arcgis.name))),
            );

      const isCcfri = arcgis
        ? arcgis.isCcfri
        : (existingFac?.isCcfri ?? customFac?.isCcfri ?? false);

      facilities.push({
        id,
        name,
        address,
        locality,
        postalCode,
        municipality,
        region,
        lat: coords.lat,
        lng: coords.lng,
        phone:
          formatPhone(disc.WorkPhone) ||
          arcgis?.phone ||
          existingFac?.phone ||
          customFac?.phone ||
          "",
        email:
          (arcgis?.email || "").trim() ||
          existingFac?.email ||
          customFac?.email ||
          "",
        website:
          websiteOverrides[id] ||
          (arcgis?.website || "").trim() ||
          existingFac?.website ||
          customFac?.website ||
          "",
        serviceType,
        ageGroups,
        vacancyInd: arcgis?.vacancyInd || "N",
        vacancyForLicense: arcgis?.vacancyForLicense || `N_${serviceType}`,
        vacancyLastUpdated: arcgis?.vacancyLastUpdated || "Unknown",
        isTenDollarDay,
        isCcfri,
        vacancyUnder36: arcgis?.vacancyUnder36 ?? false,
        vacancy30mos5yrs: arcgis?.vacancy30mos5yrs ?? false,
        vacancyLicpre: arcgis?.vacancyLicpre ?? false,
        vacancyOosGr1Age12: arcgis?.vacancyOosGr1Age12 ?? false,
      });

      claimedPermits.add(disc.permitID);
      matchedTargets.set(id, {
        facilityId: id,
        permitID: disc.permitID,
        apiLatestDate: disc.inspectionDate ? disc.inspectionDate.split("T")[0] : "",
        serviceType: disc.ServiceType || existingInsp?.serviceType || "",
        fromDiscovery: true,
      });
    }

    // 4d. Supplemental BC ArcGIS-only facilities (e.g. privacy-redacted in-home daycares)
    for (let aIdx = 0; aIdx < arcgisFeatures.length; aIdx++) {
      if (matchedArcgisIndices.has(aIdx)) continue;
      const arcgis = arcgisFeatures[aIdx];
      const existingMatch = arcgisExistingMatches[aIdx];
      let id = existingMatch?.id;
      if (!id || assignedIds.has(id)) {
        id = generateDeterministicId(
          arcgis.name,
          arcgis.address,
          usedIds,
          arcgis.facilityIdAttr,
        );
        console.log(
          `  + Assigned new deterministic ID "${id}" to supplemental ArcGIS facility: ${arcgis.name}`,
        );
      }
      assignedIds.add(id);
      usedIds.add(id);

      const existingFac = existingFacById.get(id);
      const customFac = customFacById.get(id);
      const coords = await resolveCoordinates(
        id,
        arcgis.address,
        arcgis.locality,
        { lat: arcgis.lat, lng: arcgis.lng },
        existingCoordsById,
        existingCoordsByAddr,
        false,
      );
      if (!coords) {
        console.warn(
          `  [WARN] Supplemental ArcGIS facility "${arcgis.name}" [${id}] has no valid coordinates. Skipping.`,
        );
        continue;
      }

      const municipality = getMunicipality(
        arcgis.locality,
        arcgis.postalCode,
        arcgis.address,
      );
      const isTenDollarDay =
        tenDollarOverrides[id] !== undefined
          ? tenDollarOverrides[id]
          : Boolean(
              customFac?.isTenDollarDay ||
                tenDollarNames.has(normalizeIslandHealthName(arcgis.name)),
            );

      facilities.push({
        id,
        name: arcgis.name,
        address: arcgis.address,
        locality: arcgis.locality,
        postalCode: arcgis.postalCode,
        municipality,
        region: getRegion(municipality),
        lat: coords.lat,
        lng: coords.lng,
        phone: arcgis.phone || existingFac?.phone || "",
        email: arcgis.email || existingFac?.email || "",
        website:
          websiteOverrides[id] || arcgis.website || existingFac?.website || "",
        serviceType: arcgis.serviceType || existingFac?.serviceType || "Licensed Family",
        ageGroups:
          arcgis.ageGroups.length > 0
            ? arcgis.ageGroups
            : (existingFac?.ageGroups ?? []),
        vacancyInd: arcgis.vacancyInd || "N",
        vacancyForLicense: arcgis.vacancyForLicense || `N_${arcgis.serviceType}`,
        vacancyLastUpdated: arcgis.vacancyLastUpdated || "Unknown",
        isTenDollarDay,
        isCcfri: arcgis.isCcfri,
        vacancyUnder36: arcgis.vacancyUnder36,
        vacancy30mos5yrs: arcgis.vacancy30mos5yrs,
        vacancyLicpre: arcgis.vacancyLicpre,
        vacancyOosGr1Age12: arcgis.vacancyOosGr1Age12,
      });

      const existingInsp = existingInspByFacId.get(id);
      if (existingInsp?.permitID && !claimedPermits.has(existingInsp.permitID)) {
        claimedPermits.add(existingInsp.permitID);
        matchedTargets.set(id, {
          facilityId: id,
          permitID: existingInsp.permitID,
          apiLatestDate: "",
          serviceType: existingInsp.serviceType || "",
          fromDiscovery: false,
        });
      }
    }

    // 4e. Custom facilities not already present from Island Health or BC ArcGIS
    for (const cf of customFacilities) {
      if (assignedIds.has(cf.id)) continue;
      assignedIds.add(cf.id);
      facilities.push(cf);

      const existingInsp = existingInspByFacId.get(cf.id);
      if (existingInsp?.permitID && !claimedPermits.has(existingInsp.permitID)) {
        claimedPermits.add(existingInsp.permitID);
        matchedTargets.set(cf.id, {
          facilityId: cf.id,
          permitID: existingInsp.permitID,
          apiLatestDate: "",
          serviceType: existingInsp.serviceType || "",
          fromDiscovery: false,
        });
      }
    }
  }

  facilities.sort((a, b) => a.name.localeCompare(b.name));

  // Print municipality breakdown
  const muniCounts: Record<string, number> = {};
  for (const f of facilities) {
    muniCounts[f.municipality] = (muniCounts[f.municipality] || 0) + 1;
  }
  console.log("\nMunicipality breakdown:");
  Object.entries(muniCounts)
    .sort((a, b) => b[1] - a[1])
    .forEach(([k, v]) => console.log(`  ${k}: ${v}`));

  const nextFacilitiesRaw = JSON.stringify(facilities, null, 2);
  writeFileSync(facilitiesPath, nextFacilitiesRaw);
  console.log(
    `\nWrote ${facilities.length} facilities to ${facilitiesPath} ($10/day flagged: ${facilities.filter((f) => f.isTenDollarDay).length})`,
  );

  // 5. Fetch new/updated inspection details
  const matchedEntries = Array.from(matchedTargets.values());
  matchedEntries.sort((a, b) => {
    const fetchedA = existingInspByFacId.get(a.facilityId)?.allFetched || false;
    const fetchedB = existingInspByFacId.get(b.facilityId)?.allFetched || false;
    if (!fetchedA && fetchedB) return -1;
    if (fetchedA && !fetchedB) return 1;
    return a.facilityId.localeCompare(b.facilityId);
  });

  console.log(
    `\nTotal matched inspection profiles: ${matchedEntries.length} of ${facilities.length} facilities`,
  );
  console.log(`Checking/fetching inspection details for ${matchedEntries.length} facilities...`);

  const inspections: InspectionRecord[] = [];
  let rateLimited = false;
  let limitReached = false;
  let newFetchesCount = 0;
  let consecutiveFailures = 0;

  for (let i = 0; i < matchedEntries.length; i++) {
    const entry = matchedEntries[i];
    const isTarget = !targetFacilityId || entry.facilityId === targetFacilityId;

    if (isTarget && targetFacilityId) {
      console.log(`  Processing targeted facility ${entry.facilityId}...`);
    } else if (i % 50 === 0 && !targetFacilityId) {
      console.log(
        `  Processing ${i + 1}/${matchedEntries.length} (new fetches so far: ${newFetchesCount})...`,
      );
    }

    const inspectionUrl = FACILITY_PAGE_URL(entry.permitID);
    const existing = existingInspByFacId.get(entry.facilityId);
    const facilityInspections: InspectionDetail[] = [];
    let successfullyFetched = false;
    let resolvedServiceType = entry.serviceType || existing?.serviceType || "";

    const bypassCache = (targetFacilityId !== undefined && isTarget) || forceRefresh;
    const permitChanged = Boolean(existing && existing.permitID !== entry.permitID);

    let cacheIsUpToDate = false;
    if (!bypassCache && !permitChanged) {
      if (entry.fromDiscovery && !entry.apiLatestDate) {
        if (!existing || (existing.allFetched && existing.inspections.length === 0)) {
          cacheIsUpToDate = true;
          successfullyFetched = true;
        }
      } else if (
        existing &&
        existing.allFetched &&
        Array.isArray(existing.inspections)
      ) {
        if (!entry.fromDiscovery && skipDiscovery && !targetFacilityId) {
          cacheIsUpToDate = true;
        } else if (
          entry.fromDiscovery &&
          existing.inspections.length > 0 &&
          existing.inspections[0].date === entry.apiLatestDate
        ) {
          cacheIsUpToDate = true;
        }
      }
    }

    const shouldFetchPage = isTarget && !cacheIsUpToDate;
    if (shouldFetchPage && !rateLimited && !limitReached) {
      if (newFetchesCount >= limit) {
        console.log(
          `  [Batch Limit] Reached limit of ${limit} new fetches. Skipping remaining fetches.`,
        );
        limitReached = true;
      }
    }

    if (!isTarget) {
      if (existing?.inspections) {
        facilityInspections.push(...existing.inspections);
      }
    } else if (cacheIsUpToDate) {
      if (existing?.inspections && !permitChanged) {
        facilityInspections.push(...existing.inspections);
      }
    } else if (!rateLimited && !limitReached) {
      await sleepJitter(400, 800);
      const pageResult = await fetchFacilityPage(entry.permitID);

      if (pageResult === null) {
        consecutiveFailures++;
        console.warn(
          `  Failed to fetch facility page for ${entry.permitID} (consecutive failures: ${consecutiveFailures}).`,
        );
        if (consecutiveFailures >= 5) {
          console.error(
            `  Too many consecutive failures. Flagging as rate-limited/blocked.`,
          );
          rateLimited = true;
        }
      } else {
        if (!resolvedServiceType && pageResult.serviceType) {
          resolvedServiceType = pageResult.serviceType;
        }
        let fetchSuccess = true;
        const top6 = pageResult.inspections.slice(0, 6);

        for (const insp of top6) {
          let contraventions: Contravention[] = [];
          if (inspectionDetailCache.has(insp.inspectionID) && !bypassCache) {
            contraventions = inspectionDetailCache.get(insp.inspectionID)!.contraventions;
          } else {
            await sleepJitter(400, 800);
            const fetched = await fetchContraventions(insp.inspectionID);
            if (fetched === null) {
              consecutiveFailures++;
              console.warn(
                `  Failed to fetch contraventions for inspection ${insp.inspectionID} (consecutive failures: ${consecutiveFailures}).`,
              );
              fetchSuccess = false;
              if (consecutiveFailures >= 5) {
                console.error(
                  `  Too many consecutive failures. Flagging as rate-limited/blocked.`,
                );
                rateLimited = true;
              }
              break;
            }
            contraventions = fetched;
            inspectionDetailCache.set(insp.inspectionID, {
              id: insp.inspectionID,
              date: insp.date,
              type: insp.type,
              contraventions,
            });
          }

          facilityInspections.push({
            id: insp.inspectionID,
            date: insp.date,
            type: insp.type,
            contraventions,
          });
        }

        if (fetchSuccess) {
          consecutiveFailures = 0;
          successfullyFetched = true;

          const prevIds = (existing?.inspections ?? []).map((x) => x.id).join(",");
          const nextIds = facilityInspections.map((x) => x.id).join(",");
          if (permitChanged || !existing?.allFetched || prevIds !== nextIds) {
            newFetchesCount++;
          }
        }
      }
    }

    // Fallback to cached inspections on transient error
    if (
      facilityInspections.length === 0 &&
      !successfullyFetched &&
      existing &&
      !permitChanged &&
      Array.isArray(existing.inspections)
    ) {
      facilityInspections.push(...existing.inspections);
    }

    inspections.push({
      facilityId: entry.facilityId,
      permitID: entry.permitID,
      inspectionUrl,
      serviceType: resolvedServiceType || undefined,
      inspections: facilityInspections,
      allFetched:
        successfullyFetched || (!permitChanged && (existing?.allFetched ?? false)),
    });

    // Save progress periodically during large scrapes
    if (shouldFetchPage && successfullyFetched && newFetchesCount > 0 && newFetchesCount % 15 === 0) {
      const tempInspections = [...inspections];
      for (let j = i + 1; j < matchedEntries.length; j++) {
        const rem = matchedEntries[j];
        const remExisting = existingInspByFacId.get(rem.facilityId);
        tempInspections.push({
          facilityId: rem.facilityId,
          permitID: rem.permitID,
          inspectionUrl: FACILITY_PAGE_URL(rem.permitID),
          serviceType: rem.serviceType || remExisting?.serviceType || undefined,
          inspections: remExisting?.inspections ?? [],
          allFetched: remExisting?.allFetched ?? false,
        });
      }
      tempInspections.sort((a, b) => a.facilityId.localeCompare(b.facilityId));
      writeFileSync(inspectionsPath, JSON.stringify(tempInspections, null, 2));
      console.log(
        `  [Progress Saved] Wrote temporary inspections to ${inspectionsPath} (new fetches: ${newFetchesCount})`,
      );
    }
  }

  inspections.sort((a, b) => a.facilityId.localeCompare(b.facilityId));
  const nextInspectionsRaw = JSON.stringify(inspections, null, 2);
  writeFileSync(inspectionsPath, nextInspectionsRaw);
  console.log(
    `\nDone! Wrote ${inspections.length} inspection records to ${inspectionsPath}`,
  );

  if (nextFacilitiesRaw !== prevFacilitiesRaw || nextInspectionsRaw !== prevInspectionsRaw) {
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          lastUpdated: new Date().toISOString(),
          count: facilities.length,
        },
        null,
        2,
      ),
    );
    console.log(
      `  Updated ${metaPath} (lastUpdated timestamp & count=${facilities.length})`,
    );
  } else {
    console.log(`  No data changes detected; preserved existing ${metaPath}`);
  }

  const withContraventions = inspections.filter((r) =>
    r.inspections.some((i) => i.contraventions.length > 0),
  );
  const uncorrected = inspections.filter((r) =>
    r.inspections.some((i) => i.contraventions.some((c) => !c.corrected)),
  );
  console.log(`  New/updated facilities fetched: ${newFetchesCount}`);
  console.log(`  With contraventions: ${withContraventions.length}`);
  console.log(`  With uncorrected issues: ${uncorrected.length}`);
}

main();
