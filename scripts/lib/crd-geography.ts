export type CRDRegion = "core" | "westshore" | "peninsula" | "other";

export const MUNICIPALITY_TO_REGION: Record<string, CRDRegion> = {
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

// Maps Forward Sortation Area (first 3 chars of postal code) to CRD municipality.
// Source: Canada Post FSA boundaries for Greater Victoria.
export const FSA_TO_MUNICIPALITY: Record<string, string> = {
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
export const LOCALITY_TO_MUNICIPALITY: Record<string, string> = {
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

export function getRegion(municipality: string): CRDRegion {
  return MUNICIPALITY_TO_REGION[municipality] ?? "other";
}

function matchExplicitRuralMunicipality(address: string): string | null {
  const addrLower = address.toLowerCase().trim().replace(/\broad\b/g, "rd");
  if (
    addrLower.includes("william head rd") ||
    addrLower.includes("rocky point rd") ||
    addrLower.includes("kangaroo rd") ||
    addrLower.includes("albert head rd") ||
    addrLower.includes("duke rd") ||
    (addrLower.includes("metchosin rd") &&
      !addrLower.includes("3325 metchosin") &&
      !addrLower.includes("3424 metchosin")) ||
    (addrLower.includes("happy valley rd") &&
      (addrLower.includes("3650 happy valley") ||
        addrLower.includes("4116 happy valley") ||
        addrLower.includes("4495 happy valley")))
  ) {
    return "Metchosin";
  }

  if (
    addrLower.includes("highland rd") ||
    addrLower.includes("munns rd") ||
    addrLower.includes("caleb pike rd") ||
    addrLower.includes("lost lake rd") ||
    addrLower.includes("ross durrance rd") ||
    (addrLower.includes("millstream rd") &&
      (() => {
        const numMatch = addrLower.match(/^(\d+)/);
        const num = numMatch ? parseInt(numMatch[1], 10) : 0;
        return num >= 1900;
      })())
  ) {
    return "Highlands";
  }

  return null;
}

export function getMunicipality(
  locality: string,
  postalCode: string,
  address: string,
): string {
  const localLower = locality.toLowerCase().trim();
  const addrLower = address.toLowerCase().trim();

  const explicitRural = matchExplicitRuralMunicipality(addrLower);
  if (explicitRural) return explicitRural;

  if (localLower !== "victoria" && LOCALITY_TO_MUNICIPALITY[localLower]) {
    return LOCALITY_TO_MUNICIPALITY[localLower];
  }

  const fsa = postalCode.replace(/\s/g, "").slice(0, 3).toUpperCase();

  if (fsa === "V9A") {
    const numMatch = addrLower.match(/^(\d+)/);
    const streetNumber = numMatch ? parseInt(numMatch[1], 10) : 0;

    if (
      addrLower.includes("tillicum") ||
      addrLower.includes("albina") ||
      addrLower.includes("adelaide") ||
      addrLower.includes("earl grey") ||
      addrLower.includes("obed") ||
      addrLower.includes("dunkirk")
    ) {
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
    if (
      addrLower.includes("wilson") ||
      addrLower.includes("russell") ||
      addrLower.includes("skinner") ||
      addrLower.includes("front") ||
      addrLower.includes("sherk")
    ) {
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

export function mapIslandHealthMunicipality(ihMuni: string, city: string): string {
  const m = (ihMuni || "").toLowerCase();
  if (m.includes("central saanich")) return "Central Saanich";
  if (m.includes("north saanich")) return "North Saanich";
  if (m.includes("saanich")) return "Saanich";
  if (m.includes("victoria")) return "Victoria";
  if (m.includes("oak bay")) return "Oak Bay";
  if (m.includes("esquimalt")) return "Esquimalt";
  if (m.includes("view royal")) return "View Royal";
  if (m.includes("langford")) return "Langford";
  if (m.includes("colwood")) return "Colwood";
  if (m.includes("metchosin")) return "Metchosin";
  if (m.includes("highlands")) return "Highlands";
  if (m.includes("sooke") || m.includes("juan de fuca")) return "Sooke";
  if (m.includes("sidney")) return "Sidney";

  const c = (city || "").toLowerCase();
  if (c.includes("saanichton") || c.includes("brentwood")) return "Central Saanich";
  if (c.includes("north saanich")) return "North Saanich";
  if (c.includes("saanich")) return "Saanich";
  if (c.includes("oak bay")) return "Oak Bay";
  if (c.includes("esquimalt")) return "Esquimalt";
  if (c.includes("view royal")) return "View Royal";
  if (c.includes("langford")) return "Langford";
  if (c.includes("colwood")) return "Colwood";
  if (c.includes("metchosin")) return "Metchosin";
  if (c.includes("highlands")) return "Highlands";
  if (c.includes("sooke")) return "Sooke";
  if (c.includes("sidney")) return "Sidney";
  return "Victoria";
}

/**
 * Resolve CRD municipality using explicit rural street rules first, then Island Health's
 * official Municipality field (correcting occasional Saanich addresses tagged "Victoria (City)"
 * via Saanich FSAs), falling back to Canada Post FSA / locality when Island Health is blank.
 */
export function resolveCRDMunicipality(
  locality: string,
  postalCode: string,
  address: string,
  ihMuni: string,
): string {
  const explicitRural = matchExplicitRuralMunicipality(address);
  if (explicitRural) {
    return explicitRural;
  }

  const fsa = postalCode.replace(/\s/g, "").slice(0, 3).toUpperCase();

  if (ihMuni && ihMuni.trim() && ihMuni.toLowerCase() !== "no municipality") {
    const mapped = mapIslandHealthMunicipality(ihMuni, locality);
    if (mapped === "Victoria" && FSA_TO_MUNICIPALITY[fsa] === "Saanich") {
      return "Saanich";
    }
    return mapped;
  }

  return getMunicipality(locality, postalCode, address);
}

export async function geocodeBCAddress(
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
