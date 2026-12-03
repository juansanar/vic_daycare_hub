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

interface RawFeature {
  attributes: Record<string, string | number | null>;
}

interface ApiResponse {
  features?: RawFeature[];
  exceededTransferLimit?: boolean;
}

export interface ArcGISFacility {
  facilityIdAttr: string;
  name: string;
  address: string;
  locality: string;
  postalCode: string;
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
  isCcfri: boolean;
  vacancyUnder36: boolean;
  vacancy30mos5yrs: boolean;
  vacancyLicpre: boolean;
  vacancyOosGr1Age12: boolean;
}

export function parseArcGISAgeGroups(
  a: Record<string, string | number | null>,
): string[] {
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
  if (lower.includes("3 years to kindergarten") || lower.includes("30 months")) {
    groups.push("preschool30to5");
  }
  if (lower.includes("licensed preschool")) groups.push("licensedPreschool");
  if (lower.includes("kindergarten")) groups.push("kindergarten");
  if (lower.includes("grade 1") || lower.includes("age 12")) {
    groups.push("schoolAge");
  }

  return groups;
}

/**
 * Fetch CRD child care directory records from BC ArcGIS for non-destructive enrichment
 * (isCcfri, email, official vacancy flags, and fallback coordinates/supplemental entries).
 * Returns [] if the API is unreachable so an ArcGIS outage never aborts an Island Health refresh.
 */
export async function fetchBCArcGISFacilities(): Promise<ArcGISFacility[]> {
  console.log("Fetching enrichment data from BC ArcGIS API...");
  const allFeatures: RawFeature[] = [];
  let offset = 0;
  const PAGE_SIZE = 1000;

  const localityFilter = LOCALITIES.map(
    (l) => `UPPER(LOCALITY) = '${l.toUpperCase()}'`,
  ).join(" OR ");
  const where = `(${localityFilter})`;

  try {
    while (true) {
      const params = new URLSearchParams({
        where,
        outFields: "*",
        f: "json",
        resultOffset: String(offset),
        resultRecordCount: String(PAGE_SIZE),
      });

      const url = `${API_BASE}?${params}`;
      console.log(`  Fetching ArcGIS offset=${offset}...`);

      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) {
        throw new Error(`API responded ${res.status}: ${res.statusText}`);
      }

      const data = (await res.json()) as ApiResponse;
      const features = data.features ?? [];
      allFeatures.push(...features);
      console.log(`  Got ${features.length} ArcGIS features (total: ${allFeatures.length})`);

      if (!data.exceededTransferLimit || features.length < PAGE_SIZE) {
        break;
      }
      offset += PAGE_SIZE;
    }
  } catch (err) {
    console.warn(
      "  [WARN] Failed to fetch BC ArcGIS API (continuing with Island Health + preserved enrichment):",
      err,
    );
    return [];
  }

  return allFeatures.map((f) => {
    const a = f.attributes;
    return {
      facilityIdAttr: String(a.FACILITY_ID ?? ""),
      name: String(a.OCCUPANT_NAME ?? "").trim(),
      address: String(a.STREET_ADDRESS ?? "").trim(),
      locality: String(a.LOCALITY ?? "").trim(),
      postalCode: String(a.POSTAL_CODE ?? "").trim(),
      lat: Number(a.LATITUDE) || 0,
      lng: Number(a.LONGITUDE) || 0,
      phone: String(a.CONTACT_PHONE ?? "").trim(),
      email: String(a.CONTACT_EMAIL ?? "").trim(),
      website: String(a.WEBSITE_URL ?? "").trim(),
      serviceType: String(a.SERVICE_TYPE_DESC ?? "").trim(),
      ageGroups: parseArcGISAgeGroups(a),
      vacancyInd: String(a.VACANCY_IND ?? ""),
      vacancyForLicense: String(a.VACANCY_FOR_LICENSE ?? ""),
      vacancyLastUpdated: String(a.VACANCY_LAST_UPDATE_DATE ?? ""),
      isCcfri: a.IS_CCFRI_AUTH_IND === "Y",
      vacancyUnder36: a.VACANCY_SRVC_UNDER36_IND === "Y",
      vacancy30mos5yrs: a.VACANCY_SRVC_30MOS_5YRS_IND === "Y",
      vacancyLicpre: a.VACANCY_SRVC_LICPRE_IND === "Y",
      vacancyOosGr1Age12: a.VACANCY_SRVC_OOS_GR1_AGE12_IND === "Y",
    };
  });
}
