import { parse } from "node-html-parser";
import {
  CRD_ISLAND_HEALTH_MUNICIPALITIES,
  isChildCarePermit,
} from "./island-health-names.ts";

export const PUBLIC_BASE_URL = "https://inspections.myhealthdepartment.com";
const REQUEST_BASE_URL = (
  process.env.ISLAND_HEALTH_PROXY_URL || PUBLIC_BASE_URL
).replace(/\/+$/, "");
const PROXY_TOKEN = process.env.ISLAND_HEALTH_PROXY_TOKEN || "";

export const FACILITY_PAGE_URL = (permitID: string) =>
  `${PUBLIC_BASE_URL}/island-health/ccfl-facility/?permitID=${permitID}`;
const FACILITY_FETCH_URL = (permitID: string) =>
  `${REQUEST_BASE_URL}/island-health/ccfl-facility/?permitID=${permitID}`;
const INSPECTION_FETCH_URL = (inspectionID: string) =>
  `${REQUEST_BASE_URL}/island-health/program-ccfl/inspection/?inspectionID=${inspectionID}`;

const PAGE_SIZE = 25;

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-CA,en-US;q=0.9,en;q=0.8",
};

export interface APIFacility {
  permitID: string;
  establishmentName: string;
  permitName: string;
  addressLine1: string;
  city: string;
  Municipality?: string;
  zip: string;
  WorkPhone?: string;
  inspectionID: string;
  inspectionDate: string;
  purpose: string;
  ServiceType?: string;
  permitType?: unknown;
  inspectionType?: string;
}

export interface Contravention {
  code: string;
  description: string;
  observations: string;
  correctByDate: string;
  corrected: boolean;
  correctiveActions?: string;
}

export interface InspectionDetail {
  id: string;
  date: string;
  type: string;
  contraventions: Contravention[];
}

export interface InspectionRecord {
  facilityId: string;
  permitID: string;
  inspectionUrl: string;
  serviceType?: string;
  inspections: InspectionDetail[];
  allFetched?: boolean;
}

export interface FacilityPageResult {
  inspections: { type: string; date: string; inspectionID: string }[];
  serviceType?: string;
}

let sessionCookie = "";

export function logProxyModeIfEnabled(): void {
  if (process.env.ISLAND_HEALTH_PROXY_URL) {
    console.log("Using Island Health proxy endpoint (ISLAND_HEALTH_PROXY_URL)");
  }
}

export function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export function sleepJitter(minMs = 600, maxMs = 1200) {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((r) => setTimeout(r, ms));
}

function captureCookies(res: Response): void {
  const cookieHeaders: string[] =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : res.headers.get("set-cookie")
        ? [res.headers.get("set-cookie")!]
        : [];
  if (cookieHeaders.length === 0) return;

  const cookieMap = new Map<string, string>();
  for (const pair of sessionCookie.split(/;\s*/)) {
    const eq = pair.indexOf("=");
    if (eq > 0) cookieMap.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  for (const raw of cookieHeaders) {
    const firstPart = raw.split(";")[0]?.trim();
    const eq = firstPart?.indexOf("=") ?? -1;
    if (firstPart && eq > 0) {
      cookieMap.set(firstPart.slice(0, eq), firstPart.slice(eq + 1));
    }
  }
  sessionCookie = Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function warmUpSession(): Promise<void> {
  try {
    const res = await fetch(`${REQUEST_BASE_URL}/island-health/program-ccfl`, {
      headers: {
        ...BROWSER_HEADERS,
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        ...(PROXY_TOKEN ? { "X-Proxy-Token": PROXY_TOKEN } : {}),
      },
      signal: AbortSignal.timeout(15000),
    });
    captureCookies(res);
    if (!res.ok) {
      const serverHdr = res.headers.get("server") || "unknown";
      console.warn(
        `  Session warmup returned HTTP ${res.status} (server: ${serverHdr})`,
      );
    }
  } catch (err) {
    console.warn("  Session warmup failed:", err);
  }
}

async function fetchJsonWithStatus(
  body: object,
): Promise<{ data: unknown; status: number }> {
  const maxRetries = 3;
  let attempt = 0;
  let lastStatus = 0;
  while (attempt < maxRetries) {
    try {
      const res = await fetch(`${REQUEST_BASE_URL}/`, {
        method: "POST",
        headers: {
          ...BROWSER_HEADERS,
          "Content-Type": "application/json",
          Accept: "application/json",
          Origin: PUBLIC_BASE_URL,
          Referer: `${PUBLIC_BASE_URL}/island-health/program-ccfl`,
          "Sec-Fetch-Dest": "empty",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Site": "same-origin",
          ...(PROXY_TOKEN ? { "X-Proxy-Token": PROXY_TOKEN } : {}),
          ...(sessionCookie ? { Cookie: sessionCookie } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      lastStatus = res.status;
      captureCookies(res);
      if (res.status === 403 || res.status >= 500 || res.status === 429) {
        const serverHdr = res.headers.get("server") || "unknown";
        attempt++;
        if (attempt >= maxRetries) {
          console.warn(
            `  API returned ${res.status} (server: ${serverHdr}) after ${maxRetries} attempts`,
          );
          return { data: null, status: res.status };
        }
        const waitMs = res.status === 403 ? attempt * 15000 : attempt * 3000;
        console.warn(
          `  API returned ${res.status} (server: ${serverHdr}). Retrying in ${waitMs / 1000}s (attempt ${attempt}/${maxRetries})...`,
        );
        await sleep(waitMs);
        continue;
      }
      if (!res.ok) {
        console.warn(`  API returned ${res.status}`);
        return { data: null, status: res.status };
      }
      const text = await res.text();
      if (text.trim().startsWith("<")) {
        attempt++;
        if (attempt >= maxRetries) {
          console.warn(`  API returned HTML instead of JSON after ${maxRetries} attempts`);
          return { data: null, status: res.status };
        }
        await sleep(attempt * 15000);
        continue;
      }
      return { data: JSON.parse(text), status: res.status };
    } catch (err) {
      attempt++;
      if (attempt >= maxRetries) {
        console.warn(`  fetchJson error:`, err);
        return { data: null, status: lastStatus };
      }
      await sleep(attempt * 2000);
    }
  }
  return { data: null, status: lastStatus };
}

async function fetchHtml(url: string): Promise<string | null> {
  const maxRetries = 3;
  let attempt = 0;
  while (attempt < maxRetries) {
    try {
      const res = await fetch(url, {
        headers: {
          ...BROWSER_HEADERS,
          "Sec-Fetch-Dest": "document",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "same-origin",
          ...(PROXY_TOKEN ? { "X-Proxy-Token": PROXY_TOKEN } : {}),
          ...(sessionCookie ? { Cookie: sessionCookie } : {}),
        },
        signal: AbortSignal.timeout(12000),
      });
      captureCookies(res);
      if (res.status === 403 || res.status >= 500 || res.status === 429) {
        const serverHdr = res.headers.get("server") || "unknown";
        attempt++;
        if (attempt >= maxRetries) {
          console.warn(
            `  HTTP ${res.status} (server: ${serverHdr}) on ${url} - max retries reached.`,
          );
          return null;
        }
        const waitTime = res.status === 403 ? attempt * 30000 : attempt * 3000;
        console.warn(
          `  HTTP ${res.status} (server: ${serverHdr}) on ${url}. Pausing for ${waitTime / 1000}s before retry (attempt ${attempt}/${maxRetries - 1})...`,
        );
        await sleep(waitTime);
        continue;
      }
      if (!res.ok) {
        console.warn(`  HTTP ${res.status} for ${url}`);
        return null;
      }
      return await res.text();
    } catch (err) {
      attempt++;
      if (attempt >= maxRetries) {
        console.warn(`  Fetch error for ${url}:`, err);
        return null;
      }
      console.warn(
        `  Network error/timeout fetching ${url}. Retrying in 2s (attempt ${attempt}/${maxRetries - 1})...`,
      );
      await sleep(2000);
    }
  }
  return null;
}

export async function discoverAllFacilities(): Promise<APIFacility[]> {
  console.log(
    "Discovering CRD child care facilities via Island Health API (by municipality)...",
  );
  await warmUpSession();
  const byPermit = new Map<string, APIFacility>();
  let consecutive403Munis = 0;

  for (const muni of CRD_ISLAND_HEALTH_MUNICIPALITIES) {
    let start = 0;
    let muniCount = 0;
    while (start <= 200) {
      const { data: result, status } = await fetchJsonWithStatus({
        data: {
          path: "island-health",
          programName: "ccfl",
          filters: { Municipality: muni },
          start,
          count: PAGE_SIZE,
          searchQueryOverride: null,
          searchStr: "",
          lat: 0,
          lng: 0,
          sort: {},
        },
        task: "searchInspections",
      });

      if (status === 200) {
        consecutive403Munis = 0;
      } else if (status === 403 && start === 0) {
        consecutive403Munis++;
      }

      if (!Array.isArray(result) || result.length === 0) {
        break;
      }

      for (const rec of result as APIFacility[]) {
        if (muni === "No Municipality") {
          const city = (rec.city || "").toLowerCase();
          const zip = (rec.zip || "").toUpperCase();
          if (
            !/victoria|saanich|oak bay|esquimalt|view royal|langford|colwood|metchosin|highlands|sooke|sidney|brentwood/i.test(
              city,
            ) &&
            !/^V8[LMNPRSTVWXYZ]|^V9[ABCEZ]/.test(zip)
          ) {
            continue;
          }
        }
        if (!isChildCarePermit(rec)) {
          continue;
        }
        if (!byPermit.has(rec.permitID)) {
          byPermit.set(rec.permitID, rec);
          muniCount++;
        }
      }

      if (result.length < PAGE_SIZE) {
        break;
      }
      start += PAGE_SIZE;
      await sleepJitter(250, 500);
    }
    if (byPermit.size === 0 && consecutive403Munis >= 3) {
      console.error(
        "[ERROR] Island Health API returned HTTP 403 for 3 consecutive municipalities (likely AWS WAF / IP block). Stopping discovery early.",
      );
      break;
    }
    if (muniCount > 0) {
      console.log(`  ${muni.padEnd(28)}: +${muniCount} child care permits`);
    }
    await sleepJitter(200, 400);
  }

  const unique = Array.from(byPermit.values());
  console.log(`  Discovered ${unique.length} unique CRD child care permits`);
  return unique;
}

export function parseInspectionDate(dateStr: string): string {
  const months: Record<string, string> = {
    jan: "01",
    feb: "02",
    mar: "03",
    apr: "04",
    may: "05",
    jun: "06",
    jul: "07",
    aug: "08",
    sep: "09",
    oct: "10",
    nov: "11",
    dec: "12",
  };
  const match = dateStr.match(/(\d{1,2})-(\w{3})-(\d{4})/);
  if (match) {
    const m = months[match[2].toLowerCase()];
    if (m) return `${match[3]}-${m}-${match[1].padStart(2, "0")}`;
  }
  return dateStr;
}

export function parseIslandHealthServiceTypes(rawServiceType: string): {
  serviceType: string;
  ageGroups: string[];
} {
  const s = (rawServiceType || "").toLowerCase();
  const ageGroups = new Set<string>();
  if (s.includes("301") || s.includes("under 36") || s.includes("multi")) {
    ageGroups.add("under36");
  }
  if (s.includes("302") || s.includes("30 months") || s.includes("multi")) {
    ageGroups.add("preschool30to5");
  }
  if (s.includes("303") || s.includes("preschool")) {
    ageGroups.add("licensedPreschool");
  }
  if (s.includes("305") || s.includes("312") || s.includes("school age")) {
    ageGroups.add("schoolAge");
  }

  let serviceType = "Licensed Group";
  if (s.includes("304") || s.includes("family child care")) {
    serviceType = "Licensed Family";
    if (ageGroups.size === 0) {
      ageGroups.add("under36");
      ageGroups.add("preschool30to5");
    }
  } else if (s.includes("310") || s.includes("311") || s.includes("multi")) {
    serviceType = "Licensed Multi-Age";
  } else if (s.includes("303") && !s.includes("301") && !s.includes("302")) {
    serviceType = "Licensed Preschool";
  }

  return {
    serviceType,
    ageGroups: Array.from(ageGroups),
  };
}

export function formatPhone(rawPhone?: string): string {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  if (digits.length === 10) {
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return rawPhone || "";
}

export async function fetchFacilityPage(
  permitID: string,
): Promise<FacilityPageResult | null> {
  const html = await fetchHtml(FACILITY_FETCH_URL(permitID));
  if (!html) return null;

  const root = parse(html);
  const inspections: { type: string; date: string; inspectionID: string }[] = [];

  let serviceType: string | undefined;
  for (const row of root.querySelectorAll(".w-row")) {
    const labelCol = row.querySelector(".w-col-4");
    const valCol = row.querySelector(".w-col-8");
    if (labelCol && valCol && /Service Type\(s\)/i.test(labelCol.textContent)) {
      const val = valCol.textContent.trim();
      if (val) serviceType = val;
      break;
    }
  }

  const rows = root.querySelectorAll(".section---establishment-list .w-row");
  for (const row of rows) {
    const link = row.querySelector('a[href*="inspectionID="]');
    if (!link) continue;

    const href = link.getAttribute("href") ?? "";
    const idMatch = href.match(/inspectionID=([A-F0-9-]+)/i);
    if (!idMatch) continue;

    const inspectionID = idMatch[1];
    const type = link.textContent.trim().replace(" Inspection", "");

    const cols = row.querySelectorAll(".w-col");
    const dateCol = cols[1];
    const dateText = dateCol?.querySelector("p")?.textContent.trim() ?? "";
    const date = parseInspectionDate(dateText);

    inspections.push({ type, date, inspectionID });
  }

  return { inspections, serviceType };
}

export async function fetchContraventions(
  inspectionID: string,
): Promise<Contravention[] | null> {
  const html = await fetchHtml(INSPECTION_FETCH_URL(inspectionID));
  if (!html) return null;

  const root = parse(html);
  const contraventions: Contravention[] = [];

  const obsHeader = root.querySelector(".observations-header");
  if (!obsHeader) return [];

  const parentSection = obsHeader.closest("span") ?? obsHeader.parentNode;
  const noContraText = parentSection?.textContent ?? "";
  if (/no contraventions/i.test(noContraText)) {
    return [];
  }

  const items = root.querySelectorAll(".inspection-line-item-detail.w-row");
  for (const item of items) {
    const codeCol = item.querySelector(".w-col-2");
    const descCol = item.querySelector(".w-col-10");

    if (!codeCol || !descCol) continue;

    const code = codeCol.textContent.trim();
    if (code === "Code" || !code) continue;

    const divs = descCol.querySelectorAll("div");
    let description = "";
    let observations = "";
    let correctByDate = "";
    let actionsRequired = "";
    let correctiveActions = "";

    for (const div of divs) {
      const text = div.textContent.trim();
      if (text.startsWith("Description:")) {
        description = text.replace("Description:", "").trim();
      } else if (text.startsWith("Observations:")) {
        observations = text.replace("Observations:", "").trim();
      } else if (text.startsWith("To Be Corrected By:")) {
        correctByDate = text.replace("To Be Corrected By:", "").trim();
      } else if (text.startsWith("Actions Required By Licensing:")) {
        actionsRequired = text.replace("Actions Required By Licensing:", "").trim();
      } else if (text.startsWith("Corrective Actions Taken By Licensee:")) {
        correctiveActions = text.replace("Corrective Actions Taken By Licensee:", "").trim();
      }
    }

    const corrected =
      /contravention has been addressed/i.test(actionsRequired) ||
      /no further action/i.test(actionsRequired);

    if (code) {
      contraventions.push({
        code,
        description,
        observations,
        correctByDate,
        corrected,
        correctiveActions: correctiveActions || undefined,
      });
    }
  }

  return contraventions;
}
