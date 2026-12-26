import { createClient } from "npm:@supabase/supabase-js@2";

type Platform = "web" | "telegram" | "instagram";
type SearchTarget = {
  platform: Platform;
  prefix: string;
  includeDomains?: string[];
  label: string;
};
type TavilyResult = {
  url?: string;
  title?: string;
  content?: string;
  published_date?: string;
  score?: number;
  [key: string]: unknown;
};
type RankedResult = TavilyResult & {
  provider: string;
  normalized_url: string;
  quality_score: number;
  matched_terms: string[];
  relevance_reason: string;
  geo_score: number;
  geo_city: string | null;
  geo_reason: string;
  entity_type?: string;
  entity_evidence?: string[];
  relationship_evidence?: string[];
  source_kind?: string;
  evidence_level?: string;
  topic_score?: number;
  entity_score?: number;
  public_identity: {
    platform: Platform;
    handle: string | null;
    identity_type: string | null;
    profile_url: string | null;
  };
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Bounded per-isolate memoization. It only avoids repeating deterministic text work;
// it does not change search requests, matching thresholds, ranking weights or stored data.
const NORMALIZED_TEXT_CACHE = new Map<string, string>();
const TERMS_CACHE = new Map<string, string[]>();
const ENTITY_EVIDENCE_CACHE = new Map<string, EvidenceAssessment>();
const TEXT_CACHE_LIMIT = 4096;
const EVIDENCE_CACHE_LIMIT = 1024;

function rememberCache<K, V>(cache: Map<K, V>, key: K, value: V, limit = TEXT_CACHE_LIMIT): V {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= limit) cache.delete(cache.keys().next().value as K);
  cache.set(key, value);
  return value;
}

function normalizeText(value: string): string {
  const cached = NORMALIZED_TEXT_CACHE.get(value);
  if (cached !== undefined) return cached;
  const normalized = value
    .toLowerCase()
    .replace(/[ي]/g, "ی")
    .replace(/[ك]/g, "ک")
    .replace(/[ۀة]/g, "ه")
    .replace(/[إأٱ]/g, "ا")
    .replace(/[ـًٌٍَُِّْٰ]/g, "")
    .replace(/[۰-۹]/g, (digit) => "۰۱۲۳۴۵۶۷۸۹".indexOf(digit).toString())
    .replace(/[٠-٩]/g, (digit) => "٠١٢٣٤٥٦٧٨٩".indexOf(digit).toString())
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return rememberCache(NORMALIZED_TEXT_CACHE, value, normalized);
}

const STOP_WORDS = new Set([
  "از", "به", "با", "در", "برای", "روی", "تا", "که", "این", "آن", "یک", "و", "یا", "را", "های", "ها",
  "the", "and", "for", "with", "from", "into", "about", "this", "that", "are", "was", "were", "what", "where",
  "گزارش", "گزارشهای", "پیدا", "کن", "کنید", "کنه", "بررسی", "بررسیکن", "بررسیکنید", "جستجو", "جستوجو",
  "لطفا", "لطفاً", "برام", "برایم", "بده", "بدید", "بیار", "بیارید", "شناسایی", "استخراج", "جمعآوری", "جمع", "آوری", "معرفی", "فهرست", "فهرستی",
  "محتوای", "عمومی", "منابع", "منبع", "صفحات", "صفحه", "بازه", "روز", "اخیر", "مرتبط", "درباره", "مورد", "موارد", "اطلاعات", "ثبت",
]);

function getTerms(value: string): string[] {
  const cached = TERMS_CACHE.get(value);
  if (cached) return cached;
  const terms = Array.from(new Set(
    normalizeText(value)
      .split(" ")
      .filter((term) => term.length >= 2 && !STOP_WORDS.has(term)),
  )).slice(0, 24);
  return rememberCache(TERMS_CACHE, value, terms);
}


// Generic geographic relevance checks. No fixed city blacklist/dictionary is used.
// A place-name mention is not treated as proof that a page belongs to that place.
type GeoContext = { place: string | null; aliases: string[]; evidenceAliases: string[]; kind: string | null };

function cleanPlace(value: string): string {
  const words = normalizeText(value)
    .replace(/^(?:شهرستان|شهر|محله|منطقه|استان)\s+/, "")
    .replace(/^(?:city|county|district|neighborhood|province)\s+/, "")
    .split(" ").filter(Boolean);
  const categoryWords = new Set(["باشگاه", "پیج", "پیجها", "صفحه", "صفحات", "فروشگاه", "شرکت", "اداره", "دانشگاه", "سازمان", "مراکز", "خیابان", "خیابانی", "بلوار", "کوچه", "پلاک", "واحد", "طبقه", "جنب", "میدان", "های", "ها", "استان", "شهرستان", "شهر", "محله", "منطقه", "ایران"]);
  while (words.length > 1 && (STOP_WORDS.has(words[words.length - 1]) || categoryWords.has(words[words.length - 1]))) words.pop();
  const addressStart = words.findIndex((word, index) => index > 0 && categoryWords.has(word));
  if (addressStart > 0) words.splice(addressStart);
  return words.slice(0, 3).join(" ").trim();
}

function makeGeoAliases(root: string, kind: string): string[] {
  const base = normalizeText(root).trim();
  const aliases = new Set<string>([base]);
  if (kind === "شهرستان" || kind === "شهر" || kind === "city" || kind === "county") {
    // City/county wording is treated as a shared locality search alias. This is
    // a retrieval equivalence, not a claim that the two administrative areas are identical.
    aliases.add(`شهر ${base}`);
    aliases.add(`شهرستان ${base}`);
    aliases.add(`شهر${base}`);
    aliases.add(`شهرستان${base}`);
    aliases.add(`city ${base}`);
    aliases.add(`county ${base}`);
  }
  return Array.from(aliases).filter(Boolean);
}

function makeGeoEvidenceAliases(root: string, kind: string): string[] {
  const base = normalizeText(root).trim();
  const aliases = new Set<string>();
  if (!base) return [];
  if (["شهرستان", "شهر", "city", "county"].includes(kind)) {
    aliases.add(`شهر ${base}`);
    aliases.add(`شهرستان ${base}`);
    aliases.add(`شهر${base}`);
    aliases.add(`شهرستان${base}`);
    aliases.add(`در ${base}`);
    aliases.add(`داخل ${base}`);
    aliases.add(`محدوده ${base}`);
    aliases.add(`شهر ${base}`.replace(/\s+/g, ""));
  } else {
    aliases.add(`${kind} ${base}`);
    aliases.add(`${kind}${base}`);
    aliases.add(`در ${base}`);
    aliases.add(`داخل ${base}`);
  }
  // Deliberately exclude the bare locality token: it may be a business or venue name.
  return Array.from(aliases).filter(Boolean);
}

function detectGeoContext(query: string): GeoContext {
  const q = normalizeText(query);
  const regionalMatch = q.match(/(?:^|\s)(غرب|شرق|شمال|جنوب|مرکز)\s+(?:استان\s+)?([\p{L}]+)/u);
  if (regionalMatch?.[1] && regionalMatch?.[2]) {
    const direction = regionalMatch[1], locality = regionalMatch[2];
    const place = `${direction} ${locality}`;
    return { place, aliases: Array.from(new Set([place, `${direction} استان ${locality}`])), evidenceAliases: [place, `${direction} استان ${locality}`], kind: "محدوده شهری" };
  }
  const englishRegionalMatch = q.match(/\b(west|east|north|south|central)\s+([a-z]+)/i);
  if (englishRegionalMatch?.[1] && englishRegionalMatch?.[2]) {
    const place = `${englishRegionalMatch[1].toLowerCase()} ${englishRegionalMatch[2].toLowerCase()}`;
    return { place, aliases: [place], evidenceAliases: [place], kind: "urban sector" };
  }
  const patterns: Array<{ kind: string; regex: RegExp }> = [
    { kind: "شهرستان", regex: /شهرستان\s*([\p{L}]+(?:\s+[\p{L}]+){0,2})/u },
    { kind: "شهر", regex: /شهر\s*([\p{L}]+(?:\s+[\p{L}]+){0,2})/u },
    { kind: "محله", regex: /محله\s*([\p{L}]+(?:\s+[\p{L}]+){0,2})/u },
    { kind: "منطقه", regex: /منطقه\s*([\p{L}]+(?:\s+[\p{L}]+){0,2})/u },
    { kind: "استان", regex: /استان\s*([\p{L}]+(?:\s+[\p{L}]+){0,2})/u },
    { kind: "city", regex: /\b(?:city|county)\s+([a-z]+)/i },
    { kind: "district", regex: /\b(?:district|neighborhood|province)\s+([a-z]+)/i },
  ];
  for (const entry of patterns) {
    const match = q.match(entry.regex);
    if (!match?.[1]) continue;
    const place = cleanPlace(match[1]);
    if (place.length < 2 || STOP_WORDS.has(place)) continue;
    const aliases = entry.kind === "شهر" || entry.kind === "شهرستان" || entry.kind === "city" || entry.kind === "county"
      ? makeGeoAliases(place, entry.kind)
      : Array.from(new Set([place, `${entry.kind} ${place}`, `${entry.kind}${place}`]));
    return { place, aliases, evidenceAliases: makeGeoEvidenceAliases(place, entry.kind), kind: entry.kind };
  }
  return { place: null, aliases: [], evidenceAliases: [], kind: null };
}

function normalizedContains(haystack: string, needle: string): boolean {
  const h = ` ${normalizeText(haystack)} `;
  const n = ` ${normalizeText(needle)} `;
  return h.includes(n);
}

// Only explicit address/establishment statements count as location claims.
// Incidental place mentions, hashtags, event venues and news references do not.
function extractLocationClaims(text: string): string[] {
  const n = normalizeText(text);
  const patterns = [
    /(?:آدرس|نشانی)\s*(?:دفتر مرکزی|دفتر|شرکت|فروشگاه|مجموعه|شعبه)?\s*(?:ما)?\s*[:：-]?\s*(?:استان\s+)?([\p{L}]+(?:\s+[\p{L}]+){0,2})/gu,
    /(?:مستقر در|واقع در|قرار دارد در|فعالیت دارد در|دفتر مرکزی در|شعبه در|located in|based in|headquartered in|office in|branch in)\s+(?:(?:استان|شهرستان|شهر)\s+)?([\p{L}]+(?:\s+[\p{L}]+){0,2})/giu,
    /(?:نشانی پستی|آدرس پستی)\s*[:：-]?\s*([\p{L}]+(?:\s+[\p{L}]+){0,2})/gu,
  ];
  const found: string[] = [];
  for (const pattern of patterns) {
    for (const match of n.matchAll(pattern)) {
      const value = cleanPlace(match[1] || "");
      if (value.length >= 2 && !STOP_WORDS.has(value)) found.push(value);
    }
  }
  // LinkedIn-style snippets often use `Headquarters: City, Country` rather
  // than a sentence such as `headquartered in City`. Inspect every label and
  // use the value after the LAST label (some snippets contain a category label
  // followed by the actual headquarters field).
  const hqLabels = Array.from(n.matchAll(/(?:headquarters|head office|registered office|location)\s+/giu));
  const lastHq = hqLabels[hqLabels.length - 1];
  if (lastHq && lastHq.index !== undefined) {
    const tail = n.slice(lastHq.index + lastHq[0].length).trim();
    const tokens = tail.split(/\s+/u).filter(Boolean);
    const suffixes = new Set(["iran", "palestine", "israel", "iraq", "turkey", "germany", "united", "states", "kingdom", "linkedin", "industry", "headquarters", "employees", "employee", "area"]);
    while (tokens.length && suffixes.has(tokens[tokens.length - 1])) tokens.pop();
    if (tokens.length > 1 && tokens[0] === tokens[1]) tokens.splice(1, 1);
    const value = cleanPlace(tokens.slice(0, 3).join(" "));
    if (value.length >= 2 && !STOP_WORDS.has(value)) found.push(value);
  }
  return Array.from(new Set(found));
}

function hasDirectTargetLocation(text: string, aliases: string[]): boolean {
  const n = normalizeText(text);
  const cuePatterns = [
    /(?:آدرس|نشانی)(?:\s+(?:دفتر مرکزی|دفتر|شرکت|فروشگاه|مجموعه|شعبه))?\s*[:：-]?/g,
    /(?:مستقر در|واقع در|قرار دارد در|دفتر مرکزی در|شعبه در|located in|based in|headquartered in|office in|branch in)/g,
    /(?:headquarters|head office|registered office|location)\s+/g,
  ];
  for (const pattern of cuePatterns) {
    const matches = Array.from(n.matchAll(pattern));
    // For repeated LinkedIn labels, inspect the final field, not a preceding
    // descriptive phrase such as "Civil Engineering Headquarters".
    const selected = /headquarters|head office|registered office|location/i.test(pattern.source) ? matches.slice(-1) : matches;
    for (const match of selected) {
      const start = (match.index || 0) + match[0].length;
      const window = n.slice(start, start + 75);
      if (aliases.some(alias => normalizedContains(window.split(/[,|;\n]/u)[0], alias))) return true;
    }
  }
  return false;
}

function hasTargetLocalityEvidence(text: string, geo: GeoContext): boolean {
  if (!geo.place) return false;
  const normalized = normalizeText(text);
  if (geo.evidenceAliases.some(alias => normalizedContains(normalized, alias))) return true;
  // A bare place name is accepted only when immediately introduced by a geographic cue.
  const escaped = geo.place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const contextual = new RegExp(`(?:در|داخل|محدوده|شهر|شهرستان|استان)\\s+${escaped}(?=\\s|$|[،,])`, "u");
  return contextual.test(normalized);
}

function geoAssessment(query: string, title: string, content: string, geo = detectGeoContext(query)): {
  city: string | null;
  score: number;
  mismatch: boolean;
  reason: string;
} {
  if (!geo.place) return { city: null, score: 50, mismatch: false, reason: "محدوده مکانی مشخصی از عبارت جست‌وجو استخراج نشد" };
  const titleMatch = hasTargetLocalityEvidence(title, geo);
  const contentMatch = hasTargetLocalityEvidence(content, geo);
  const titleDirect = hasDirectTargetLocation(title, geo.evidenceAliases);
  const contentDirect = hasDirectTargetLocation(content, geo.evidenceAliases);
  const claims = extractLocationClaims(`${title} ${content}`);
  const conflicting = claims.filter(place => !geo.aliases.some(alias => normalizedContains(place, alias) || normalizedContains(alias, place)));
  if (titleDirect || contentDirect) {
    return { city: geo.place, score: 96, mismatch: false, reason: `نشانی/محل استقرار صریح برای ${geo.place} در متن نتیجه دیده شد` };
  }
  // A different explicit address is a conflict. A mere mention of another place
  // elsewhere in a post is not enough to reject a local result.
  if (conflicting.length) {
    return { city: geo.place, score: 0, mismatch: true, reason: `نشانی یا محل استقرار صریح دیگری ثبت شده: ${conflicting.slice(0, 2).join("، ")}` };
  }
  if (titleMatch) return { city: geo.place, score: 68, mismatch: false, reason: `نام محدوده در عنوان دیده شد؛ نشانی مستقل هنوز تأیید نشده` };
  if (contentMatch) return { city: geo.place, score: 42, mismatch: false, reason: `نام محدوده در متن دیده شد؛ ممکن است اشاره محتوایی باشد` };
  return { city: geo.place, score: 8, mismatch: false, reason: `هیچ شاهد مکانی قابل انتساب به ${geo.place} در عنوان یا متن نتیجه یافت نشد` };
}

function normalizeUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/^(utm_.+|fbclid|gclid|igshid|ref|source)$/i.test(key)) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    parsed.pathname = parsed.pathname.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
    return parsed.toString();
  } catch {
    return null;
  }
}

function extractPublicIdentity(rawUrl: string, platform: Platform) {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const parts = url.pathname.split("/").filter(Boolean);

    if (platform === "telegram" && (host === "t.me" || host.endsWith(".t.me"))) {
      const first = parts[0] || "";
      const reserved = new Set(["s", "share", "joinchat", "addstickers", "addemoji", "proxy", "iv", "c"]);
      if (!first || reserved.has(first.toLowerCase()) || first.startsWith("+")) {
        return { platform, handle: null, identity_type: null, profile_url: null };
      }
      const handle = first.replace(/^@/, "");
      if (!/^[a-zA-Z0-9_]{5,}$/.test(handle)) {
        return { platform, handle: null, identity_type: null, profile_url: null };
      }
      return {
        platform,
        handle: `@${handle}`,
        identity_type: "public_telegram_username",
        profile_url: `https://t.me/${handle}`,
      };
    }

    if (platform === "instagram" && (host === "instagram.com" || host.endsWith(".instagram.com"))) {
      const first = parts[0] || "";
      const reserved = new Set([
        "p", "reel", "reels", "stories", "explore", "accounts", "direct", "about",
        "legal", "developer", "tags", "locations", "tv",
      ]);
      if (!first || reserved.has(first.toLowerCase()) || first.startsWith("+")) {
        return { platform, handle: null, identity_type: null, profile_url: null };
      }
      if (!/^[a-zA-Z0-9._]{1,30}$/.test(first)) {
        return { platform, handle: null, identity_type: null, profile_url: null };
      }
      return {
        platform,
        handle: `@${first}`,
        identity_type: "public_instagram_username",
        profile_url: `https://www.instagram.com/${first}/`,
      };
    }
  } catch {
    // Invalid or unsupported URL: no public identity can be extracted.
  }
  return { platform, handle: null, identity_type: null, profile_url: null };
}

function pageQuery(query: string, platform: Platform, page: number): string {
  if (page <= 1) return query;
  const variants: Record<Platform, string[]> = {
    web: ["additional public sources", "other reports and articles", "related official documents", "independent coverage"],
    telegram: ["public Telegram channel posts", "public t.me messages", "other public Telegram channels", "public Telegram announcements"],
    instagram: ["public Instagram posts", "public Instagram reels", "other public Instagram pages", "public instagram.com content"],
  };
  const terms = variants[platform];
  return `${query} ${terms[(page - 2) % terms.length]}`;
}

function cleanSearchPhrase(query: string): string {
  const cleaned = normalizeText(query)
    .replace(/(?:^|\s)(?:لطفا\s+)?(?:(?:برایم|برام)\s+)?(?:پیدا\s+کنید?|جستجو\s+کنید?|جستوجو\s+کنید?|بررسی\s+کنید?|شناسایی\s+کنید?|استخراج\s+کنید?|معرفی\s+کنید?|فهرست\s+کنید?)(?=\s|$)/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.split(" ").length >= 2 ? cleaned : query.trim();
}

function replaceLocalityForm(query: string, place: string, replacement: string): string {
  const escaped = place.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const labeled = new RegExp(`(?:شهرستان|شهر|محله|منطقه|استان)\\s+${escaped}`, "u");
  if (labeled.test(query)) return query.replace(labeled, replacement);
  const bare = new RegExp(`(^|\\s)${escaped}(?=\\s|$)`, "u");
  return query.replace(bare, (_match, prefix) => `${prefix}${replacement}`);
}

function intentSearchTerms(intent: QueryIntent): string {
  const terms: Record<QueryIntent, string> = {
    company: "شرکت کارخانه واحد تولیدی کارگاه صنعتی",
    person: "متخصص کارشناس مهندس پژوهشگر مدیر",
    job_listing: "آگهی استخدام جذب نیرو فرصت شغلی",
    job_holder: "پروفایل حرفه ای سوابق شغلی کارکنان",
    organization: "سازمان انجمن موسسه نهاد تشکل جریان سیاسی اپوزیسیون گروه سیاسی جنبش سیاسی ائتلاف سیاسی",
    place: "موقعیت نشانی آدرس",
    service: "ارائه خدمات مرکز خدماتی",
    activity: "فعالیت مجموعه خدمات کسب و کار",
    gym: "باشگاه بدنسازی مجموعه ورزشی",
    education: "آموزشگاه مرکز آموزشی دوره",
    event: "رویداد همایش نمایشگاه برنامه",
    social_page: "پیج صفحه عمومی پروفایل شبکه اجتماعی",
    product: "محصول تولیدات فروش عرضه",
    legal_person: "شخص حقوقی شماره ثبت شناسه ملی اساسنامه شرکت موسسه بنیاد تعاونی",
    political_party: "حزب سیاسی تشکل سیاسی ائتلاف سیاسی دفتر حزب اعضا دبیرخانه",
    none: "",
  };
  return terms[intent] || "";
}

function buildQueryPlan(query: string, platform: Platform, page: number, intentOverride?: QueryIntent, aiSearchTerms = ""): string[] {
  const searchPhrase = cleanSearchPhrase(query);
  const base = pageQuery(searchPhrase, platform, page).trim();
  const terms = getTerms(searchPhrase);
  const geo = detectGeoContext(query);
  const localityTokens = new Set((geo.place || "").split(" ").filter(Boolean));
  for (const label of ["شهر", "شهرستان", "محله", "منطقه", "استان", "city", "county", "district", "neighborhood", "province"]) localityTokens.add(label);
  const topicalTerms = terms.filter(term => !localityTokens.has(term));
  const compact = (topicalTerms.length ? topicalTerms : terms).slice(0, 12).join(" ");
  const intent = intentOverride || detectQueryIntent(query);
  const intentTerms = intentSearchTerms(intent);
  const aiTerms = aiSearchTerms.trim().slice(0, 320);
  const platformTerms: Record<Platform, string> = {
    web: "وب سایت رسمی صفحه تماس نشانی",
    telegram: "کانال عمومی تلگرام t.me",
    instagram: "پیج عمومی اینستاگرام instagram",
  };
  // V20 deliberately varies the locality form: V19's `!normalizedContains(base, geo.place)`
  // condition was almost always false because the requested place was already in `base`.
  const alternateLocality = geo.place
    ? geo.aliases.slice(1).find(alias => !normalizedContains(searchPhrase, alias))
    : undefined;
  const localityVariant = alternateLocality ? replaceLocalityForm(searchPhrase, geo.place!, alternateLocality) : "";
  const locationEvidenceTerms = geo.place ? "نشانی آدرس محل فعالیت دفتر شعبه" : "";
  const candidates = [
    base,
    `"${searchPhrase}"`,
    compact ? `${compact} ${geo.place || ""} ${platformTerms[platform]} ${aiTerms}` : `${searchPhrase} ${platformTerms[platform]} ${aiTerms}`,
    localityVariant ? `${localityVariant} ${intentTerms} ${aiTerms}` : `${searchPhrase} ${intentTerms} ${locationEvidenceTerms} ${aiTerms}`,
    `${searchPhrase} ${intentTerms} ${locationEvidenceTerms} ${platformTerms[platform]} ${aiTerms}`,
  ];
  return Array.from(new Set(candidates.map(x => x.replace(/\s+/g, " ").trim()).filter(Boolean))).slice(0, 5);
}

// Result deduplication is URL-based only. Similar titles are not sufficient evidence
// that two pages represent the same business, person, organization or source.

type QueryIntent =
  | "company" | "person" | "job_listing" | "job_holder" | "organization"
  | "place" | "service" | "activity" | "gym" | "education" | "event"
  | "social_page" | "product" | "legal_person" | "political_party" | "none";

type SourceKind = "personal_profile" | "company_profile" | "organization_profile" | "telegram_channel" | "telegram_group" | "instagram_page" | "instagram_post" | "job_listing" | "education" | "event" | "news" | "directory" | "service_page" | "general_page";
type EvidenceAssessment = {
  score: number;
  reason: string;
  entityType: string;
  entityEvidence: string[];
  relationshipEvidence: string[];
  sourceKind: SourceKind;
  evidenceLevel: "strong" | "moderate" | "weak";
};

function hasAnyTerm(text: string, terms: string[]): boolean {
  return terms.some((term) => normalizedContains(text, term));
}

// Query parsing gives explicit noun heads precedence over broad topic words.
// This remains deterministic heuristic classification, not an AI identity claim.
function detectQueryIntent(query: string): QueryIntent {
  const q = normalizeText(query);
  if (hasAnyTerm(q, ["آگهی استخدام", "فرصت شغلی", "استخدام", "جذب نیرو", "نیروی مورد نیاز", "کاریابی", "ارسال رزومه", "job opening", "job vacancy", "hiring"])) return "job_listing";
  if (hasAnyTerm(q, ["افراد شاغل", "کارکنان", "کارمندان", "پرسنل", "شاغلین", "شاغلان", "نیروی انسانی فعال", "کارکنان فعلی", "people working", "employees working", "شاغل در", "فعالان شاغل"])) return "job_holder";
  if (hasAnyTerm(q, ["باشگاه", "بدنسازی", "فیتنس", "سالن ورزشی", "gym", "fitness club"])) return "gym";
  if (hasAnyTerm(q, ["شخص حقوقی", "اشخاص حقوقی", "موجودیت حقوقی", "legal entity", "legal person"])) return "legal_person";
  if (hasAnyTerm(q, ["حزب سیاسی", "احزاب سیاسی", "حزب", "احزاب", "political party"])) return "political_party";
  if (hasAnyTerm(q, ["شرکت", "شرکتها", "شرکتهای", "کسب و کار", "استارتاپ", "کارخانه", "تولیدکننده", "برند", "business", "company", "startup", "manufacturer"])) return "company";
  if (hasAnyTerm(q, ["سازمان", "موسسه", "مؤسسه", "انجمن", "نهاد", "بنیاد", "اتحادیه", "اداره", "جریان سیاسی", "تشکل سیاسی", "ائتلاف سیاسی", "سازمان سیاسی", "اپوزیسیون", "گروه سیاسی", "جنبش سیاسی", "political movement", "opposition movement", "political organization", "organization", "association", "institute"])) return "organization";
  if (hasAnyTerm(q, ["شخص حقیقی", "اشخاص حقیقی", "افراد حقیقی", "متخصص", "متخصصان", "پژوهشگر", "پژوهشگران", "مهندس", "مهندسان", "افراد", "اشخاص", "شخص", "مدیرعامل", "مدیران", "رزومه", "پروفایل فردی", "کارشناس", "کارشناسان", "person", "expert", "engineer", "researcher"])) return "person";
  if (hasAnyTerm(q, ["آموزشگاه", "دانشگاه", "مدرسه", "دوره آموزشی", "کلاس آموزشی", "آموزش", "training", "course", "university", "school"])) return "education";
  if (hasAnyTerm(q, ["رویداد", "نمایشگاه", "همایش", "کنفرانس", "وبینار", "کارگاه", "سمینار", "event", "conference", "exhibition", "webinar"])) return "event";
  if (hasAnyTerm(q, [
    "خدمات", "سرویس", "ارائه دهنده", "ارائه خدمات", "پیمانکار", "service provider", "services",
    "ناخن کار", "ناخنکار", "ناخن کاران", "ناخنکاران", "کاشت ناخن", "طراحی ناخن", "سالن زیبایی", "سالن آرایش", "nail artist", "nail technician", "nail tech",
    "آرایشگر", "میکاپ آرتیست", "میکاپ کار", "مژه کار", "اکستنشن مژه", "hair stylist", "makeup artist", "lash technician", "beauty salon", "barber",
  ])) return "service";
  if (hasAnyTerm(q, ["محصول", "محصولات", "کالا", "تولیدات", "product", "products", "goods"])) return "product";
  if (hasAnyTerm(q, ["مکان", "موقعیت", "آدرس", "نشانی", "محدوده", "نقاط", "locations", "places", "address"])) return "place";
  if (hasAnyTerm(q, ["فعالیت", "حوزه فعالیت", "زمینه فعالیت", "پروژه های اجرا", "سوابق اجرایی", "عملکرد", "چه کار می کند", "what does", "activities", "operations"])) return "activity";
  if (hasAnyTerm(q, ["پیج", "پیجها", "صفحه", "صفحات", "صفحات عمومی", "کانال", "گروه تلگرام", "گروه عمومی", "اکانت", "پروفایل", "صفحه اینستاگرام", "کانال تلگرام", "instagram page", "telegram channel", "telegram group"])) return "social_page";
  return "none";
}


type CommandInterpretation = {
  intent: QueryIntent;
  entityKind: "natural_person" | "legal_person" | "company" | "organization" | "political_party" | "public_social_page" | "place" | "service_provider" | "activity" | "event" | "product" | "job_listing" | "job_holder" | "education" | "gym" | "unknown";
  presenceFormat: "website" | "instagram" | "telegram" | "multiple" | "unspecified";
  searchTerms: string[];
  activityFocus: string;
  relationshipFocus: string;
};

const ALLOWED_INTENTS = new Set<QueryIntent>([
  "company", "person", "job_listing", "job_holder", "organization", "place", "service", "activity", "gym", "education", "event", "social_page", "product", "legal_person", "political_party", "none",
]);

function fallbackInterpretation(query: string): CommandInterpretation {
  const intent = detectQueryIntent(query);
  const entityKind: CommandInterpretation["entityKind"] = intent === "person" ? "natural_person"
    : intent === "legal_person" ? "legal_person"
    : intent === "company" ? "company"
    : intent === "political_party" ? "political_party"
    : intent === "organization" ? "organization"
    : intent === "social_page" ? "public_social_page"
    : intent === "service" ? "service_provider"
    : intent === "place" ? "place"
    : intent === "activity" ? "activity"
    : intent === "event" ? "event"
    : intent === "product" ? "product"
    : intent === "job_listing" ? "job_listing"
    : intent === "job_holder" ? "job_holder"
    : intent === "education" ? "education"
    : intent === "gym" ? "gym" : "unknown";
  const q = normalizeText(query);
  const presenceFormat = hasAnyTerm(q, ["اینستاگرام", "instagram"]) && hasAnyTerm(q, ["تلگرام", "telegram"]) ? "multiple"
    : hasAnyTerm(q, ["اینستاگرام", "instagram", "پیج اینستا"]) ? "instagram"
    : hasAnyTerm(q, ["تلگرام", "telegram", "کانال تلگرام", "گروه تلگرام"]) ? "telegram"
    : hasAnyTerm(q, ["وب سایت", "وبسایت", "سایت", "website"]) ? "website" : "unspecified";
  return { intent, entityKind, presenceFormat, searchTerms: [], activityFocus: "", relationshipFocus: "" };
}

function sanitizeInterpretation(raw: unknown, fallback: CommandInterpretation): CommandInterpretation {
  if (!raw || typeof raw !== "object") return fallback;
  const x = raw as Record<string, unknown>;
  let intent = typeof x.intent === "string" && ALLOWED_INTENTS.has(x.intent as QueryIntent) ? x.intent as QueryIntent : fallback.intent;
  const entityKinds = new Set<CommandInterpretation["entityKind"]>(["natural_person", "legal_person", "company", "organization", "political_party", "public_social_page", "place", "service_provider", "activity", "event", "product", "job_listing", "job_holder", "education", "gym", "unknown"]);
  const formats = new Set<CommandInterpretation["presenceFormat"]>(["website", "instagram", "telegram", "multiple", "unspecified"]);
  const entityKind = typeof x.entity_kind === "string" && entityKinds.has(x.entity_kind as CommandInterpretation["entityKind"]) ? x.entity_kind as CommandInterpretation["entityKind"] : fallback.entityKind;
  // Keep the entity-kind axis authoritative when the model's intent label conflicts.
  const intentByEntity: Partial<Record<CommandInterpretation["entityKind"], QueryIntent>> = {
    natural_person: "person", legal_person: "legal_person", company: "company", organization: "organization",
    political_party: "political_party", public_social_page: "social_page", place: "place", service_provider: "service",
    activity: "activity", event: "event", product: "product", job_listing: "job_listing", job_holder: "job_holder",
    education: "education", gym: "gym",
  };
  if (intentByEntity[entityKind]) intent = intentByEntity[entityKind]!;
  const presenceFormat = typeof x.presence_format === "string" && formats.has(x.presence_format as CommandInterpretation["presenceFormat"]) ? x.presence_format as CommandInterpretation["presenceFormat"] : fallback.presenceFormat;
  const searchTerms = Array.isArray(x.search_terms) ? x.search_terms.filter((v): v is string => typeof v === "string").map(v => normalizeText(v)).filter(v => v.length >= 2 && v.length <= 60).slice(0, 8) : [];
  const safeFocus = (v: unknown) => typeof v === "string" ? normalizeText(v).slice(0, 100) : "";
  // The model cannot change the actual source_scope, locality parser, ranking, or database behavior.
  return { intent, entityKind, presenceFormat, searchTerms, activityFocus: safeFocus(x.activity_focus), relationshipFocus: safeFocus(x.relationship_focus) };
}

async function interpretCommandWithGroq(query: string): Promise<{ interpretation: CommandInterpretation; mode: "groq" | "fallback"; reason?: string }> {
  const fallback = fallbackInterpretation(query);
  const apiKey = Deno.env.get("GROQ_API_KEY");
  if (!apiKey) return { interpretation: fallback, mode: "fallback", reason: "GROQ_API_KEY is not configured" };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5500);
  try {
    const result = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      signal: controller.signal,
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen/qwen3.8-27b",
        temperature: 0,
        max_tokens: 420,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "You are a Persian search-command parser for a public-information search engine. Return ONLY one JSON object. Understand the user's intent, do not answer the search. Distinguish entity kind from digital presence format: a person/company/legal entity/organization/political party can have a website, Instagram page, or Telegram channel; a page is not itself the entity kind. Do not infer a private person's political beliefs or affiliations. Political parties and public political organizations may be classified only when explicitly requested as public entities. Distinguish natural persons from legal persons; companies from other organizations; formal political parties from broader political movements, opposition groups and coalitions (classify the latter as organizations, not automatically as parties). Preserve explicit location and activity meaning but do not invent facts. Search terms should be short Persian/English retrieval synonyms, maximum 8. Allowed intent values: company, person, job_listing, job_holder, organization, place, service, activity, gym, education, event, social_page, product, legal_person, political_party, none. entity_kind values: natural_person, legal_person, company, organization, political_party, public_social_page, place, service_provider, activity, event, product, job_listing, job_holder, education, gym, unknown. presence_format values: website, instagram, telegram, multiple, unspecified. JSON keys: intent, entity_kind, presence_format, search_terms, activity_focus, relationship_focus. If ambiguous use intent none and entity_kind unknown. Never change which platform the system searches." },
          { role: "user", content: query.slice(0, 1000) },
        ],
      }),
    });
    if (!result.ok) throw new Error(`Groq HTTP ${result.status}`);
    const payload = await result.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new Error("Groq returned no command interpretation");
    const parsed = JSON.parse(content);
    const interpretation = sanitizeInterpretation(parsed, fallback);
    if (!ALLOWED_INTENTS.has(interpretation.intent)) throw new Error("Invalid intent");
    return { interpretation, mode: "groq" };
  } catch (error) {
    const reason = error instanceof Error ? error.message.slice(0, 120) : "Groq unavailable";
    return { interpretation: fallback, mode: "fallback", reason };
  } finally {
    clearTimeout(timeout);
  }
}

function classifySource(title: string, content: string, platform: Platform, sourceUrl = ""): SourceKind {
  const t = normalizeText(title), c = normalizeText(content), all = `${t} ${c}`;
  // Platform presence and represented entity are separate dimensions.
  // URL path is the strongest available format clue for public Instagram results.
  if (platform === "telegram") {
    const url = sourceUrl.toLowerCase();
    if (/t\.me\/(?:joinchat\/|\+)/i.test(url) || hasAnyTerm(all, ["لینک دعوت گروه", "گروه عمومی تلگرام", "گروه تلگرام", "group chat", "public group"])) return "telegram_group";
    if (/t\.me\/s\//i.test(url) || hasAnyTerm(all, ["کانال", "channel", "subscribers", "دنبال کنندگان", "اعضا کانال", "پست کانال"])) return "telegram_channel";
    // A public t.me username is commonly a channel, but the result is still unverified.
    if (/https?:\/\/(?:www\.)?t\.me\/[a-z0-9_]{5,}/i.test(url)) return "telegram_channel";
    return "general_page";
  }
  if (platform === "instagram") {
    let path = "";
    try { path = new URL(sourceUrl).pathname.toLowerCase(); } catch { /* URL may be absent */ }
    if (/^\/(?:p|reel|reels|tv)\//.test(path) || hasAnyTerm(t, ["پست اینستاگرام", "ریلز اینستاگرام", "instagram post", "instagram reel", "reel video"])) return "instagram_post";
    return "instagram_page";
  }
  if (hasAnyTerm(t, ["استخدام", "فرصت شغلی", "job opening", "we are hiring"]) || hasAnyTerm(c, ["ارسال رزومه", "شرایط احراز", "حقوق و مزایا", "apply now"])) return "job_listing";
  if (hasAnyTerm(t, ["دوره آموزشی", "آموزشگاه", "ثبت نام کلاس", "training course"]) || hasAnyTerm(c, ["شهریه", "سرفصل دوره", "ثبت نام دوره"])) return "education";
  if (hasAnyTerm(t, ["همایش", "نمایشگاه", "وبینار", "کنفرانس", "رویداد", "exhibition", "conference"])) return "event";
  if (hasAnyTerm(t, ["اخبار", "خبر", "گزارش", "تحلیل", "news", "report"]) || hasAnyTerm(c, ["به گزارش", "خبرگزاری", "گفتگو با", "اعلام کرد"])) return "news";
  if (hasAnyTerm(all, ["لیست شرکت ها", "فهرست شرکت ها", "دایرکتوری", "بانک اطلاعات", "directory", "yellow pages"])) return "directory";
  const formalCompanyEvidence = ["شماره ثبت", "شناسه ملی", "مسئولیت محدود", "سهامی خاص", "گروه صنعتی", "خط تولید", "کارخانه", "تولید کننده", "تولیدی", "محصولات صنعتی", "کاتالوگ محصولات", "business registration", "limited liability", "joint stock", "manufacturing", "factory", "industrial", "manufacturer"];
  const companyOperations = ["خدمات مهندسی", "پروژه صنعتی", "پروژه های صنعتی", "قرارداد سازمانی", "مشتریان سازمانی", "تامین کننده", "توزیع کننده", "پیمانکار", "فروش عمده", "نصب و راه اندازی", "نگهداری صنعتی", "شرکت خدماتی", "شرکت پیمانکاری", "شرکت بازرگانی", "شرکت فنی مهندسی", "corporate services", "industrial project", "supplier", "distributor", "contractor", "wholesale"];
  if (hasAnyTerm(all, formalCompanyEvidence) || (hasAnyTerm(t, ["شرکت", "company", "کارخانه", "گروه صنعتی"]) && hasAnyTerm(all, companyOperations))) return "company_profile";
  if (hasAnyTerm(t, ["درباره ما", "تماس با ما", "شرکت", "company", "our team"]) || hasAnyTerm(c, ["شماره ثبت", "شناسه ملی", "مسئولیت محدود", "سهامی خاص"])) return "company_profile";
  if (hasAnyTerm(t, ["انجمن", "سازمان", "موسسه", "بنیاد", "اتحادیه", "حزب", "organization", "association"]) || hasAnyTerm(all, ["دبیرخانه", "کمیته مرکزی", "دفتر سیاسی", "هیئت مدیره انجمن", "political party"])) return "organization_profile";
  if (hasAnyTerm(all, ["رزومه", "درباره من", "سوابق کاری", "تجربه کاری", "portfolio", "linkedin", "github", "researchgate", "orcid"])) return "personal_profile";
  if (hasAnyTerm(all, ["خدمات", "مشاوره", "پشتیبانی", "طراحی", "تعمیر", "فروش", "service provider"])) return "service_page";
  return "general_page";
}

function assessEntityEvidence(intent: QueryIntent, title: string, content: string, platform: Platform, sourceUrl = ""): EvidenceAssessment {
  const cacheKey = `${intent}\u0000${platform}\u0000${sourceUrl}\u0000${title}\u0000${content}`;
  const cached = ENTITY_EVIDENCE_CACHE.get(cacheKey);
  if (cached) return cached;
  const t = normalizeText(title), c = normalizeText(content), all = `${t} ${c}`;
  const count = (terms: string[], source = all) => terms.filter(term => normalizedContains(source, term)).length;
  const tc = (terms: string[]) => count(terms, t), bc = (terms: string[]) => count(terms, c);
  const hiring = ["آگهی استخدام", "فرصت شغلی", "استخدام", "جذب نیرو", "ارسال رزومه", "حقوق و مزایا", "شرح وظایف", "job opening", "we are hiring"];
  const training = ["دوره آموزشی", "ثبت نام دوره", "آموزشگاه", "کلاس آموزشی", "سرفصل دوره", "شهریه", "training course", "enroll now"];
  const events = ["نمایشگاه", "همایش", "وبینار", "کنفرانس", "رویداد", "کارگاه", "exhibition", "conference", "webinar"];
  const profile = ["رزومه", "درباره من", "سوابق کاری", "تجربه کاری", "پروفایل شخصی", "نمونه کار", "portfolio", "linkedin", "github", "researchgate", "orcid"];
  const roles = ["متخصص", "مهندس", "پژوهشگر", "محقق", "توسعه دهنده", "برنامه نویس", "کارشناس", "مدیر فنی", "استاد", "عضو هیئت علمی", "developer", "engineer", "researcher", "data scientist"];
  const company = [
    "درباره شرکت", "تماس با ما", "شماره ثبت", "شناسه ملی", "مسئولیت محدود", "سهامی خاص", "محصولات",
    "خط تولید", "کارخانه", "شرکت", "گروه صنعتی", "تولیدی", "تولید کننده", "محصولات صنعتی",
    "شرکت خدماتی", "شرکت پیمانکاری", "شرکت بازرگانی", "شرکت فنی مهندسی", "خدمات مهندسی",
    "دفتر مرکزی", "شعبه", "نمایندگی", "تامین کننده", "توزیع کننده", "پیمانکار", "فروش عمده",
    "قرارداد سازمانی", "مشتریان سازمانی", "company", "about us", "our team", "our products", "manufacturer", "manufacturing", "industrial", "factory",
  ];
  const organization = ["انجمن", "سازمان", "موسسه", "بنیاد", "اتحادیه", "دبیرخانه", "اعضا", "هیئت مدیره", "حزب", "جریان سیاسی", "تشکل سیاسی", "ائتلاف سیاسی", "دفتر سیاسی", "political party", "political movement", "organization", "association", "institute"];
  const address = ["آدرس", "نشانی", "مستقر در", "واقع در", "شعبه", "دفتر", "located in", "based in", "address", "branch", "office"];
  const work = ["پروژه اجرا", "پروژه های اجرا شده", "پروژه های انجام شده", "نمونه پروژه", "سوابق اجرایی", "فعالیت های انجام شده", "خدمات ارائه شده", "محصول تولیدی", "مشتریان", "قرارداد", "فعالیت می کند", "ارائه می دهد", "تجربه عملی", "implemented", "delivered", "portfolio", "case study"];
  const services = [
    "خدمات", "سرویس", "ارائه خدمات", "مشاوره", "پشتیبانی", "طراحی", "تولید", "تعمیر", "فروش", "service", "consulting", "support",
    "ناخن", "کاشت ناخن", "ترمیم ناخن", "ژلیش", "لمینت ناخن", "طراحی ناخن", "مانیکور", "پدیکور", "nail", "nails", "nail artist", "nail tech", "nail technician",
    "سالن زیبایی", "آرایشگاه", "میکاپ", "مژه", "اکستنشن مژه", "hair stylist", "makeup artist", "lash technician", "beauty salon", "barber",
  ];
  const employment = ["مشغول به کار", "شاغل در", "فعال در شرکت", "عضو تیم", "همکاری با", "کارشناس شرکت", "کار می کند در", "فعالیت حرفه ای در", "currently working", "works at", "employed by", "مدیرعامل", "بنیانگذار", "هم بنیانگذار", "عضو هیئت مدیره"];
  const relation = ["واقع در", "مستقر در", "دفتر در", "شعبه در", "ارائه می دهد", "ارائه کننده", "تامین کننده", "همکاری با", "متعلق به", "زیرمجموعه", "وابسته به", "مدیرعامل", "بنیانگذار", "هم بنیانگذار", "عضو تیم", "شاغل در", "works at", "based in", "located in", "provides", "supplier", "subsidiary", "member of", "founded by", "partnered with", "serves"];
  const entityEvidence: string[] = [];
  const relationshipEvidence: string[] = [];
  const addEvidence = (target: string[], terms: string[]) => { for (const term of terms) if (normalizedContains(all, term) && !target.includes(term)) target.push(term); };
  const sourceKind = classifySource(title, content, platform, sourceUrl);
  let score = 48;
  let reason = "نوع موجودیت در عبارت جست‌وجو مشخص نیست";
  let entityType = "نامشخص";

  switch (intent) {
    case "person": {
      entityType = "شخص";
      addEvidence(entityEvidence, [...profile, ...roles]);
      addEvidence(relationshipEvidence, [...employment, ...work]);
      const p = tc(profile) * 2 + bc(profile), r = tc(roles) * 2 + bc(roles), w = bc(work);
      const distract = tc([...hiring, ...training, ...events]) * 2 + bc([...hiring, ...training, ...events]);
      score = 15 + Math.min(32, p * 8) + Math.min(32, r * 9) + Math.min(20, w * 5) - Math.min(65, distract * 12);
      if (sourceKind === "personal_profile") score += 12;
      if (sourceKind === "news") score -= 4; // News can expose publicly named people and roles; keep it as a lead.
      if (sourceKind === "directory") score -= 12;
      reason = "هویت فردی، عنوان تخصصی و شواهد سابقه یا کار حرفه‌ای";
      break;
    }
    case "job_holder": {
      entityType = "فرد شاغل";
      addEvidence(entityEvidence, [...profile, ...roles]); addEvidence(relationshipEvidence, employment);
      const p = tc(profile) * 2 + bc(profile), r = tc(roles) * 2 + bc(roles), e = count(employment);
      const distract = tc(hiring) * 2 + bc(hiring);
      score = 12 + Math.min(25, p * 6) + Math.min(28, r * 7) + Math.min(38, e * 13) - Math.min(65, distract * 15);
      if (sourceKind === "personal_profile") score += 10;
      reason = "شواهد هویت فرد، عنوان شغلی و رابطه کاری";
      break;
    }
    case "job_listing": {
      entityType = "آگهی استخدام"; addEvidence(entityEvidence, hiring);
      const h = tc(hiring) * 2 + bc(hiring); const employer = count(["شرایط احراز", "شرح وظایف", "ارسال رزومه", "apply now", "job description"]);
      score = 12 + Math.min(55, h * 13) + Math.min(25, employer * 8);
      reason = "نشانه‌های جذب نیرو، شرایط احراز و اقدام برای درخواست شغل"; break;
    }
    case "company": {
      entityType = "شرکت/کسب‌وکار"; addEvidence(entityEvidence, company); addEvidence(relationshipEvidence, [...address, ...work, ...services]);
      const p = tc(company) * 2 + bc(company), ops = count([...work, ...services]), distract = (tc([...training, ...events, ...hiring]) * 2) + bc([...training, ...events, ...hiring]);
      score = 12 + Math.min(48, p * 8) + Math.min(28, ops * 6) - Math.min(60, distract * 11);
      if (sourceKind === "company_profile") score += 14;
      if (sourceKind === "news") score -= 4; // Local reporting can reveal a company, project, branch or named contact.
      if (sourceKind === "directory") score -= 10;
      if (sourceKind === "instagram_page" || sourceKind === "telegram_channel") {
        if (hasAnyTerm(all, ["شرکت", "company", "رسمی", "official"])) score = Math.min(100, score + 6);
      }
      if (sourceKind === "instagram_post") score = Math.max(0, score - 8);
      reason = "شواهد هویت کسب‌وکار و فعالیت یا خدمات واقعی"; break;
    }
    case "organization":
    case "legal_person":
    case "political_party": {
      entityType = intent === "legal_person" ? "شخص حقوقی" : intent === "political_party" ? "حزب/تشکل سیاسی عمومی" : "سازمان/نهاد";
      const legalEvidence = ["شماره ثبت", "شناسه ملی", "شخص حقوقی", "مسئولیت محدود", "سهامی خاص", "تعاونی", "اساسنامه", "ثبت شده", "ثبت قانونی", "legal entity", "registration number", "national id"];
      const partyEvidence = ["حزب", "دبیرکل", "کمیته مرکزی", "دفتر حزب", "عضویت حزبی", "انتخابات", "بیانیه حزب", "political party", "party leadership"];
      const requestedEvidence = intent === "legal_person" ? [...organization, ...company, ...legalEvidence] : intent === "political_party" ? [...organization, ...partyEvidence] : organization;
      addEvidence(entityEvidence, requestedEvidence);
      addEvidence(relationshipEvidence, ["اعضا", "هیئت مدیره", "دبیرخانه", ...work]);
      const p = tc(requestedEvidence) * 2 + bc(requestedEvidence), structure = count(["اعضا", "هیئت مدیره", "دبیرخانه", "اساسنامه", "شعبه", ...legalEvidence]), distract = tc([...training, ...events, ...hiring]) * 2 + bc([...training, ...events, ...hiring]);
      score = 12 + Math.min(48, p * 8) + Math.min(25, structure * 7) - Math.min(55, distract * 10);
      if (sourceKind === "organization_profile" || sourceKind === "company_profile") score += 14;
      const partyTerms = ["حزب", "دبیرکل", "کمیته مرکزی", "دفتر حزب", "بیانیه حزب", "عضویت حزبی", "انتخابات", "political party", "party leadership"];
      const partyHits = count(partyTerms);
      if (intent === "political_party") {
        if (partyHits < 2) score = Math.max(0, score - 18);
        if (partyHits >= 3) score = Math.min(100, score + 8);
      } else if (intent === "organization" && partyHits >= 3) score = Math.min(100, score + 4);
      if (sourceKind === "telegram_channel" || sourceKind === "instagram_page") score = Math.min(100, score + 5);
      reason = intent === "legal_person" ? "شواهد هویت حقوقی، ثبت و ساختار قانونی" : intent === "political_party" ? "شواهد موجودیت حزب یا تشکل سیاسی عمومی" : "شواهد هویت نهادی، اعضا و ساختار سازمانی";
      break;
    }
    case "place": {
      entityType = "مکان"; addEvidence(entityEvidence, address); addEvidence(relationshipEvidence, ["مستقر در", "واقع در", "شعبه", "دفتر", "located in", "based in"]);
      score = 20 + Math.min(75, (tc(address) * 2 + bc(address)) * 10);
      reason = "شواهد نشانی، استقرار یا موقعیت مکانی"; break;
    }
    case "service": {
      entityType = "ارائه‌دهنده خدمت"; addEvidence(entityEvidence, services); addEvidence(relationshipEvidence, work);
      const p = tc(services) * 2 + bc(services), workCount = count(work), distract = tc([...events, ...training]) * 2 + bc([...events, ...training]);
      score = 15 + Math.min(55, p * 8) + Math.min(25, workCount * 6) - Math.min(40, distract * 12);
      if (sourceKind === "service_page") score += 10;
      reason = "شواهد ارائه خدمت و نمونه فعالیت یا پروژه"; break;
    }
    case "activity": {
      entityType = "فعالیت/پروژه"; addEvidence(entityEvidence, work); addEvidence(relationshipEvidence, [...company, ...roles, ...services]);
      const p = tc(work) * 2 + bc(work), distract = tc([...events, ...training]) * 2;
      score = 15 + Math.min(70, p * 9) - Math.min(45, distract * 11);
      reason = "شواهد انجام فعالیت یا پروژه، نه صرفاً اشاره خبری یا آموزشی"; break;
    }
    case "gym": {
      entityType = "باشگاه ورزشی"; const gym = ["باشگاه", "بدنسازی", "فیتنس", "سالن ورزشی", "مربی", "سانس تمرین", "عضویت"];
      addEvidence(entityEvidence, gym); addEvidence(relationshipEvidence, ["ثبت نام", "عضویت", "سانس تمرین", "مربی", ...address]);
      const p = tc(gym) * 2 + bc(gym), distract = tc([...training, ...events]);
      score = 18 + Math.min(72, p * 10) - Math.min(35, distract * 10);
      reason = "نشانه‌های خود باشگاه و خدمات ورزشی"; break;
    }
    case "education": {
      entityType = "مرکز/محتوای آموزشی"; const edu = ["آموزشگاه", "دانشگاه", "مدرسه", "دوره آموزشی", "ثبت نام", "سرفصل", "مدرس", "شهریه"];
      addEvidence(entityEvidence, edu); score = 18 + Math.min(78, (tc(edu) * 2 + bc(edu)) * 9);
      reason = "نشانه‌های ارائه‌دهنده آموزش یا دوره آموزشی"; break;
    }
    case "event": {
      entityType = "رویداد"; addEvidence(entityEvidence, events); addEvidence(relationshipEvidence, ["تاریخ برگزاری", "محل برگزاری", "ثبت نام"]);
      score = 18 + Math.min(80, (tc(events) * 2 + bc([...events, "تاریخ برگزاری", "محل برگزاری", "ثبت نام"])) * 10);
      reason = "نشانه‌های رویداد، زمان یا محل برگزاری"; break;
    }
    case "social_page": {
      entityType = "صفحه/کانال/گروه عمومی";
      addEvidence(entityEvidence, ["instagram.com", "t.me", "کانال", "گروه", "پیج", "صفحه رسمی", "دنبال کنید", "پست", "استوری", "channel", "group", "page"]);
      addEvidence(relationshipEvidence, ["اعضا", "دنبال کنندگان", "subscribers", "members", "مدیر", "ادمین"]);
      if (sourceKind === "telegram_channel") { score = 72; reason = "نتیجه از مسیر عمومی تلگرام؛ نوع کانال نیازمند تأیید URL/محتواست"; }
      else if (sourceKind === "telegram_group") { score = 68; reason = "نشانه‌های گروه عمومی تلگرام"; }
      else if (sourceKind === "instagram_page") { score = 70; reason = "صفحه عمومی اینستاگرام؛ هویت مالک تأیید نشده"; }
      else if (sourceKind === "instagram_post") { score = 55; reason = "پست یا ریل اینستاگرام، نه لزوماً صفحه مستقل"; }
      else { score = platform !== "web" ? 66 : 40; reason = "نشانه‌های صفحه یا کانال عمومی"; }
      score += Math.min(18, entityEvidence.length * 3);
      break;
    }
    case "product": {
      entityType = "محصول"; const products = ["محصول", "تولیدات", "کالا", "مدل", "برند", "product", "products", "catalog", "specifications"];
      addEvidence(entityEvidence, products); addEvidence(relationshipEvidence, ["تولید", "ساخت", "عرضه", "فروش", "توزیع", "manufactured", "produced", "sold by"]);
      score = 15 + Math.min(65, (tc(products) * 2 + bc(products)) * 9) + Math.min(20, count(["تولید", "ساخت", "عرضه", "فروش", "توزیع"]) * 5);
      reason = "شواهد هویت محصول و ارتباط آن با تولیدکننده یا عرضه‌کننده"; break;
    }
    case "none": {
      entityType = "موضوع عمومی"; addEvidence(entityEvidence, [...profile, ...company, ...organization, ...roles, ...services, ...work]);
      addEvidence(relationshipEvidence, [...relation, ...employment]);
      score = 55; reason = "موضوع عمومی؛ نوع موجودیت از عبارت جست‌وجو قطعی نیست"; break;
    }
  }

  const distractorCount = tc([...hiring, ...training, ...events]) + bc([...hiring, ...training, ...events]);
  if (intent !== "job_listing" && intent !== "event" && intent !== "education" && distractorCount >= 3) score -= Math.min(25, distractorCount * 4);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const strong = entityEvidence.length >= 3 && (relationshipEvidence.length >= 2 || sourceKind === "personal_profile" || sourceKind === "company_profile" || sourceKind === "organization_profile");
  const moderate = entityEvidence.length >= 2 || relationshipEvidence.length >= 2;
  const assessment: EvidenceAssessment = {
    score,
    reason: `${reason}: ${score}/100`,
    entityType,
    entityEvidence: entityEvidence.slice(0, 8),
    relationshipEvidence: relationshipEvidence.slice(0, 8),
    sourceKind,
    evidenceLevel: strong ? "strong" : moderate ? "moderate" : "weak",
  };
  return rememberCache(ENTITY_EVIDENCE_CACHE, cacheKey, assessment, EVIDENCE_CACHE_LIMIT);
}

function containsTerm(text: string, term: string): boolean {
  return normalizedContains(text, term);
}

// Query-focus matching: when a query asks for a particular business/activity subtype,
// generic mentions of a company or service are not enough to earn a high rank.
// This is a positive-evidence model, not a blacklist of unrelated professions.
function assessRequestedBusinessFocus(query: string, title: string, content: string): {
  applies: boolean;
  scoreDelta: number;
  reason: string | null;
} {
  const q = normalizeText(query);
  const requestedProduction = hasAnyTerm(q, [
    "تولیدی", "تولید کننده", "تولیدکننده", "تولیدکنندگان", "صنعتی", "کارخانه",
    "واحد تولیدی", "شرکت تولیدی", "شرکت های تولیدی", "شرکتهای تولیدی",
    "manufacturing", "manufacturer", "industrial manufacturer", "factory",
  ]);
  if (!requestedProduction) return { applies: false, scoreDelta: 0, reason: null };

  const t = normalizeText(title);
  const c = normalizeText(content);
  const strongTerms = [
    "خط تولید", "خطوط تولید", "کارخانه", "واحد تولیدی", "تولید کننده", "تولیدکننده",
    "تولیدی", "فرآوری", "مونتاژ", "قطعه سازی", "ماشین سازی", "ریخته گری",
    "تزریق پلاستیک", "ساخت تجهیزات", "تولید محصولات", "محصولات تولیدی",
    "manufacturing", "manufacturer", "factory", "production line", "assembly",
    "machinery manufacturing", "industrial equipment manufacturing",
  ];
  const supportingTerms = [
    "محصولات صنعتی", "تجهیزات صنعتی", "قطعات صنعتی", "ماشین آلات", "تجهیزات تولید",
    "ظرفیت تولید", "فرآیند تولید", "مواد اولیه", "سوله تولید", "کارگاه تولید",
    "industrial products", "industrial equipment", "industrial components",
    "production capacity", "raw materials",
  ];
  const countHits = (text: string, terms: string[]) => terms.filter(term => normalizedContains(text, term)).length;
  const titleStrong = countHits(t, strongTerms);
  const bodyStrong = countHits(c, strongTerms);
  const supporting = countHits(`${t} ${c}`, supportingTerms);
  const strong = titleStrong + bodyStrong;
  if (strong >= 2 || (strong >= 1 && supporting >= 1)) {
    const boost = Math.min(12, 5 + strong * 2 + Math.min(3, supporting));
    return { applies: true, scoreDelta: boost, reason: `شواهد مثبت فعالیت تولیدی/صنعتی (${strong} نشانه اصلی و ${supporting} نشانه پشتیبان)` };
  }
  if (strong === 1 || supporting >= 2) {
    return { applies: true, scoreDelta: -4, reason: `شواهد تولیدی/صنعتی محدود است (${strong} نشانه اصلی و ${supporting} نشانه پشتیبان)` };
  }
  return { applies: true, scoreDelta: -18, reason: "نوع فعالیت تولیدی/صنعتی در عنوان یا متن نتیجه پشتیبانی کافی ندارد" };
}

function scoreResult(
  query: string,
  queryTerms: string[],
  item: TavilyResult,
  platform: Platform,
  geoContext: GeoContext = detectGeoContext(query),
  queryIntent: QueryIntent = detectQueryIntent(query),
  presenceFormat: CommandInterpretation["presenceFormat"] = "unspecified",
  activityFocus = "",
  relationshipFocus = "",
): RankedResult | null {
  if (!item.url) return null;
  const normalizedUrl = normalizeUrl(String(item.url));
  if (!normalizedUrl) return null;
  const title = String(item.title || ""), content = String(item.content || "");
  const normalizedTitle = normalizeText(title), normalizedContent = normalizeText(content);
  const combined = `${normalizedTitle} ${normalizedContent}`;
  const geoTerms = new Set((geoContext.place || "").split(" ").filter(Boolean));
  for (const label of ["شهر", "شهرستان", "محله", "منطقه", "استان", "city", "county", "district", "neighborhood", "province"]) geoTerms.add(label);
  // Do not count the locality itself as topical evidence: geography is scored
  // independently below, preventing a mere place-name mention from inflating topic relevance.
  const topicTerms = queryTerms.filter(term => !geoTerms.has(term));
  const scoringTerms = topicTerms.length ? topicTerms : queryTerms;
  const matchedTerms = scoringTerms.filter(term => containsTerm(combined, term));
  const titleMatches = scoringTerms.filter(term => containsTerm(normalizedTitle, term));
  const termCoverage = scoringTerms.length ? matchedTerms.length / scoringTerms.length : 0;
  const titleCoverage = scoringTerms.length ? titleMatches.length / scoringTerms.length : 0;
  const tavilyScore = Math.max(0, Math.min(1, Number(item.score) || 0));
  const normalizedQuery = normalizeText(query);
  const exactPhraseMatch = normalizedQuery.length >= 5 && normalizedContains(combined, normalizedQuery);
  const baseScore = Math.min(1, tavilyScore * 0.25 + termCoverage * 0.35 + titleCoverage * 0.25 + (exactPhraseMatch ? 0.15 : 0));
  const geo = geoAssessment(query, title, content, geoContext);
  const hasGeoTarget = Boolean(geoContext.place);
  const intent = assessEntityEvidence(queryIntent, title, content, platform, String(item.url || ""));
  const businessFocus = queryIntent === "company"
    ? assessRequestedBusinessFocus(query, title, content)
    : { applies: false, scoreDelta: 0, reason: null as string | null };
  const topicScore = baseScore * 100;
  const geoScore = geo.score;
  const entityScore = intent.score;
  // Groq may clarify the requested activity/relationship, but only matching
  // public text earns a small deterministic boost; it never changes identity or locality.
  const activityTerms = getTerms(activityFocus).slice(0, 8);
  const relationshipTerms = getTerms(relationshipFocus).slice(0, 8);
  const activityHits = activityTerms.filter(term => containsTerm(combined, term)).length;
  const relationshipHits = relationshipTerms.filter(term => containsTerm(combined, term)).length;
  const focusBoost = Math.min(8, activityHits * 2) + Math.min(4, relationshipHits * 2);
  let quality = hasGeoTarget
    ? topicScore * 0.34 + entityScore * 0.22 + geoScore * 0.44
    : topicScore * 0.53 + entityScore * 0.32 + 15;

  // Query-focus adjustments are applied before evidence caps so a keyword boost
  // can never override weak identity or uncertain-location safeguards.
  // Aggregator/recruitment pages can mention many unrelated employers; keep them
  // discoverable, but rank them below direct evidence of the requested business.
  if (queryIntent === "company" && intent.sourceKind === "job_listing") quality -= 8;
  if (queryIntent === "company" && intent.sourceKind === "directory") quality -= 6;
  if (businessFocus.applies) quality += businessFocus.scoreDelta;
  quality += focusBoost;

  // A requested digital-presence format is a ranking preference, never a scope override.
  // The user's selected source_scope remains authoritative.
  if (presenceFormat === "instagram" && platform === "instagram") quality += 7;
  if (presenceFormat === "telegram" && platform === "telegram") quality += 7;
  if (presenceFormat === "website" && platform === "web") quality += 7;

  // Evidence caps prevent a strong keyword hit from masquerading as verified identity,
  // employment, company activity or local presence.
  const localNewsLead = intent.sourceKind === "news" && hasGeoTarget && geo.score >= 55 && topicScore >= 35 && intent.entityEvidence.length >= 1;
  if (intent.evidenceLevel === "weak") quality = Math.min(quality, localNewsLead ? 67 : 59);
  if (intent.evidenceLevel !== "strong" && ["person", "job_holder", "company", "organization", "legal_person", "political_party"].includes(queryIntent)) quality = Math.min(quality, localNewsLead ? 72 : 74);
  if (hasGeoTarget && geo.score < 30) quality = Math.min(quality, 38);
  if (hasGeoTarget && geo.mismatch) quality = Math.min(quality, 12);
  // News is a discovery lead when it is topically relevant and attributable to the requested locality.
  // It remains below strong direct evidence and never overrides a geographic conflict.
  if (intent.sourceKind === "news" && !["event", "activity"].includes(queryIntent)) quality = Math.min(quality, localNewsLead ? 72 : 58);
  if (intent.sourceKind === "directory" && ["person", "job_holder", "company", "organization", "legal_person", "political_party"].includes(queryIntent)) quality = Math.min(quality, 62);
  const qualityScore = Math.max(0, Math.min(100, Math.round(quality)));
  const reasons: string[] = [];
  if (tavilyScore > 0) reasons.push("امتیاز ارتباط موتور جست‌وجو");
  if (matchedTerms.length) reasons.push(`تطبیق ${matchedTerms.length} واژه از ${scoringTerms.length} واژه موضوعی`);
  if (titleMatches.length) reasons.push("وجود واژه‌های جست‌وجو در عنوان");
  if (exactPhraseMatch) reasons.push("تطبیق عبارت کامل");
  reasons.push(intent.reason);
  if (intent.entityEvidence.length) reasons.push(`شواهد موجودیت: ${intent.entityEvidence.slice(0, 4).join("، ")}`);
  if (intent.relationshipEvidence.length) reasons.push(`شواهد ارتباط: ${intent.relationshipEvidence.slice(0, 4).join("، ")}`);
  reasons.push(`نوع منبع: ${intent.sourceKind}`);
  reasons.push(`سطح شواهد: ${intent.evidenceLevel}`);
  if (businessFocus.reason) reasons.push(businessFocus.reason);
  if (activityHits) reasons.push(`تطبیق محور فعالیت تفسیری در ${activityHits} واژه`);
  if (relationshipHits) reasons.push(`تطبیق محور ارتباطی تفسیری در ${relationshipHits} واژه`);
  return {
    ...item,
    provider: "Tavily public index",
    normalized_url: normalizedUrl,
    quality_score: qualityScore,
    matched_terms: matchedTerms,
    relevance_reason: [...reasons, ...(hasGeoTarget ? [geo.reason] : [])].join("؛ "),
    geo_score: geo.score,
    geo_city: geo.city,
    geo_reason: geo.reason,
    entity_type: intent.entityType,
    entity_evidence: intent.entityEvidence,
    relationship_evidence: intent.relationshipEvidence,
    source_kind: intent.sourceKind,
    evidence_level: intent.evidenceLevel,
    topic_score: Math.round(topicScore),
    entity_score: entityScore,
    public_identity: extractPublicIdentity(String(item.url), platform),
  } as RankedResult;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return response({ error: "Method not allowed" }, 405);

  let supabase: ReturnType<typeof createClient> | null = null;
  let jobId: string | null = null;

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const tavilyKey = Deno.env.get("TAVILY_API_KEY");
    const publishableKeys = Deno.env.get("SUPABASE_PUBLISHABLE_KEYS");
    let publishableKey = Deno.env.get("SUPABASE_ANON_KEY");

    if (publishableKeys) {
      try {
        publishableKey = JSON.parse(publishableKeys).default || publishableKey;
      } catch {
        throw new Error("SUPABASE_PUBLISHABLE_KEYS secret is not valid JSON");
      }
    }

    if (!supabaseUrl || !publishableKey || !tavilyKey) {
      return response({
        error: "Server configuration is incomplete. Check SUPABASE_URL, Supabase publishable/anon key, and TAVILY_API_KEY secrets.",
      }, 500);
    }

    // Public-link mode: use the Supabase publishable/anon key and enforce access through RLS.
    supabase = createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const body = await req.json();
    jobId = body.job_id;
    if (!jobId || typeof jobId !== "string") {
      return response({ error: "job_id is required" }, 400);
    }

    const pageValue = Number(body.page ?? 1);
    const page = Number.isInteger(pageValue) ? Math.max(1, Math.min(20, pageValue)) : 1;

    const { data: job, error: jobError } = await supabase
      .from("osint_jobs")
      .select("*")
      .eq("id", jobId)
      .single();

    if (jobError || !job) return response({ error: "Job not found or access denied" }, 404);
    if (job.status !== "queued") return response({ error: "Job is not queued" }, 409);

    const scope = String(job.source_scope || "web").toLowerCase();
    const scopeConfig: Record<string, SearchTarget[]> = {
      web: [{ platform: "web", prefix: "", label: "وب" }],
      telegram: [{ platform: "telegram", prefix: "", includeDomains: ["t.me"], label: "تلگرام عمومی" }],
      instagram: [{ platform: "instagram", prefix: "", includeDomains: ["instagram.com"], label: "اینستاگرام عمومی" }],
      multi: [
        { platform: "web", prefix: "", label: "وب" },
        { platform: "telegram", prefix: "", includeDomains: ["t.me"], label: "تلگرام عمومی" },
        { platform: "instagram", prefix: "", includeDomains: ["instagram.com"], label: "اینستاگرام عمومی" },
      ],
    };

    const targets = scopeConfig[scope];
    if (!targets) {
      return response({ error: `Unsupported source_scope: ${scope}. Use web, telegram, instagram, or multi.` }, 400);
    }

    const query = String(job.command || "").trim().slice(0, 1000);
    if (!query) return response({ error: "The search command is empty" }, 400);
    // AI is used once per job for command interpretation only. Search, locality,
    // evidence assessment, ranking, pagination and persistence remain deterministic.
    const commandParse = await interpretCommandWithGroq(query);
    const interpretation = commandParse.interpretation;
    // Diagnostic only: records whether Groq parsed the command or local fallback ran.
    // Deliberately excludes the user's query, search terms, API key and result data.
    console.log("[NEXUS_GROQ_STATUS]", JSON.stringify({
      provider: commandParse.mode,
      intent: interpretation.intent,
      entity_kind: interpretation.entityKind,
      presence_format: interpretation.presenceFormat,
      fallback_reason: commandParse.reason || null,
    }));
    const queryTerms = getTerms(query);
    // Geographic extraction remains the existing deterministic parser.
    const queryGeoContext = detectGeoContext(query);
    const queryIntent = interpretation.intent;

    const { error: updateError } = await supabase
      .from("osint_jobs")
      .update({ status: "running", error_message: null })
      .eq("id", jobId);
    if (updateError) throw updateError;

    // Keep five Basic searches per selected platform. Four broad queries run first;
    // the fifth existing slot can become a local-news discovery query on social sources.
    let totalCreditsUsed = 0;
    const isPersianQuery = /[\u0600-\u06FF]/u.test(query);
    const platformTerms: Record<Platform, string> = {
      web: "وب سایت رسمی خبر گزارش",
      telegram: "کانال عمومی تلگرام",
      instagram: "پیج عمومی اینستاگرام",
    };
    const runTavilyQuery = async (target: SearchTarget, expandedQuery: string): Promise<TavilyResult[]> => {
      const tavilyResponse = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${tavilyKey}` },
        body: JSON.stringify({
          query: `${target.prefix}${expandedQuery}`.trim(), search_depth: "basic", topic: "general",
          max_results: 20, include_answer: false, include_raw_content: false, include_usage: true,
          ...(isPersianQuery ? { language: "fa", filter_by_language: false } : {}),
          ...(target.includeDomains ? { include_domains: target.includeDomains, include_domains_mode: "restrict" } : {}),
        }),
      });
      if (!tavilyResponse.ok) {
        const detail = await tavilyResponse.text();
        throw new Error(`Tavily search failed (${tavilyResponse.status}): ${detail.slice(0, 220)}`);
      }
      const data = await tavilyResponse.json();
      totalCreditsUsed += Number(data?.usage?.credits) || 1;
      return (Array.isArray(data.results) ? data.results : []) as TavilyResult[];
    };
    const rankRawResults = (target: SearchTarget, expandedQuery: string, rawResults: TavilyResult[], lead?: { title: string; url: string } | null): RankedResult[] => {
      const rankedResults: RankedResult[] = [];
      for (const rawItem of rawResults) {
        const ranked = scoreResult(query, queryTerms, rawItem, target.platform, queryGeoContext, queryIntent, interpretation.presenceFormat, interpretation.activityFocus, interpretation.relationshipFocus);
        if (!ranked || (ranked.geo_city && ranked.geo_score === 0)) continue;
        try {
          const parsed = new URL(ranked.normalized_url);
          const host = parsed.hostname.toLowerCase();
          if (target.platform === "telegram" && !(host === "t.me" || host.endsWith(".t.me"))) continue;
          if (target.platform === "instagram" && !(host === "instagram.com" || host.endsWith(".instagram.com"))) continue;
          rankedResults.push({ ...ranked, expanded_query: expandedQuery,
            ...(lead ? { discovery_origin: "local_news_followup", discovery_lead_title: lead.title, discovery_lead_url: lead.url } : {}),
          } as RankedResult);
        } catch { /* Ignore malformed URLs. */ }
      }
      return rankedResults;
    };
    const initialRuns = await Promise.all(targets.map(async target => {
      const queryPlan = buildQueryPlan(query, target.platform, page, queryIntent, [...interpretation.searchTerms, interpretation.activityFocus, interpretation.relationshipFocus].filter(Boolean).join(" "));
      const firstQueries = queryPlan.slice(0, Math.max(0, queryPlan.length - 1));
      const allResults: RankedResult[] = [], queryResultCounts: number[] = [];
      let rawHits = 0;
      for (const expandedQuery of firstQueries) {
        const raw = await runTavilyQuery(target, expandedQuery);
        rawHits += raw.length; queryResultCounts.push(raw.length);
        allResults.push(...rankRawResults(target, expandedQuery, raw));
      }
      return { target, queryPlan, allResults, queryResultCounts, rawHits };
    }));
    const localNewsLeads = initialRuns.filter(run => run.target.platform === "web").flatMap(run => run.allResults)
      .filter(item => item.source_kind === "news" && item.geo_score >= 55 && Number(item.topic_score || 0) >= 35 && (item.entity_evidence || []).length >= 1)
      .sort((a,b) => b.quality_score-a.quality_score)
      .filter((item,index,list) => list.findIndex(other => other.normalized_url === item.normalized_url) === index).slice(0,2);
    const discoveryLead = localNewsLeads[0] ? { title: String(localNewsLeads[0].title || "").slice(0,180), url: String(localNewsLeads[0].url || "") } : null;
    const searchRuns = await Promise.all(initialRuns.map(async run => {
      const { target, queryPlan, allResults, queryResultCounts } = run;
      const standardFinalQuery = queryPlan[queryPlan.length - 1] || query;
      let finalQuery = standardFinalQuery;
      let usedLead: { title: string; url: string } | null = null;
      if (target.platform !== "web" && discoveryLead && queryGeoContext.place) {
        const title = normalizeText(discoveryLead.title).slice(0,150);
        const topical = getTerms(query).filter(term => !(queryGeoContext.place || "").split(" ").includes(term)).slice(0,8).join(" ");
        finalQuery = `"${title}" ${queryGeoContext.place} ${topical} ${platformTerms[target.platform]}`.replace(/\s+/g," ").trim().slice(0,420);
        usedLead = discoveryLead;
      }
      const finalRaw = await runTavilyQuery(target, finalQuery);
      queryResultCounts.push(finalRaw.length);
      allResults.push(...rankRawResults(target, finalQuery, finalRaw, usedLead));
      const unique = new Map<string, RankedResult>();
      for (const ranked of allResults.sort((a,b) => b.quality_score-a.quality_score)) if (!unique.has(ranked.normalized_url)) unique.set(ranked.normalized_url, ranked);
      return { target, expanded_query: queryPlan[0] || query,
        results: Array.from(unique.values()).sort((a,b) => b.quality_score-a.quality_score),
        candidates: unique.size, raw_hits: run.rawHits + finalRaw.length, query_result_counts: queryResultCounts,
        queries_run: queryPlan.length, news_followup_used: Boolean(usedLead) };
    }));

    let foundCount = 0;
    let duplicateCount = 0;
    let insertFailureCount = 0;
    const rawHitCount = searchRuns.reduce((sum, run) => sum + run.raw_hits, 0);
    const uniqueCandidateCount = searchRuns.reduce((sum, run) => sum + run.candidates, 0);
    const sourceCounts: Record<string, { found: number; saved: number; duplicates: number }> = {};
    const candidates: Array<{ target: SearchTarget; item: RankedResult; publishedAt: string | null }> = [];
    const batchGlobalUrls = new Set<string>();

    for (const run of searchRuns) {
      sourceCounts[run.target.platform] = { found: 0, saved: 0, duplicates: 0 };

      // Exclude URLs already collected for this exact query, workspace and platform.
      // Other searches in the workspace must not suppress relevant results.
      const { data: previousRows, error: previousError } = await supabase
        .from("osint_items")
        .select("source_url,content_text,metadata")
        .eq("workspace_id", job.workspace_id)
        .eq("platform", run.target.platform)
        .eq("metadata->>search_query", query)
        .range(0, 1999);

      if (previousError) throw previousError;

      const existingUrls = new Set<string>();
      for (const row of previousRows || []) {
        const normalized = row.source_url ? normalizeUrl(String(row.source_url)) : null;
        if (normalized) existingUrls.add(normalized);
      }

      for (const item of run.results) {
        foundCount++;
        sourceCounts[run.target.platform].found++;
        if (existingUrls.has(item.normalized_url) || batchGlobalUrls.has(item.normalized_url)) {
          duplicateCount++;
          sourceCounts[run.target.platform].duplicates++;
          continue;
        }

        batchGlobalUrls.add(item.normalized_url);
        let publishedAt: string | null = null;
        if (item.published_date) {
          const parsedDate = new Date(String(item.published_date));
          if (!Number.isNaN(parsedDate.getTime())) publishedAt = parsedDate.toISOString();
        }

        candidates.push({ target: run.target, item, publishedAt });
        existingUrls.add(item.normalized_url);
      }
    }

    // Aim for up to 100 new records per mission. First reserve a fair share
    // for each selected platform, then fill remaining places by relevance.
    candidates.sort((a, b) => b.item.quality_score - a.item.quality_score);
    const perSourceCap = Math.ceil(100 / targets.length);
    const pageResults: typeof candidates = [];
    const selected = new Set<string>();
    const candidatesByPlatform = new Map<Platform, typeof candidates>();
    for (const candidate of candidates) {
      const bucket = candidatesByPlatform.get(candidate.target.platform) || [];
      bucket.push(candidate);
      candidatesByPlatform.set(candidate.target.platform, bucket);
    }
    for (const target of targets) {
      const sourceItems = (candidatesByPlatform.get(target.platform) || []).slice(0, perSourceCap);
      for (const item of sourceItems) {
        if (pageResults.length >= 100) break;
        pageResults.push(item);
        selected.add(item.item.normalized_url);
      }
    }
    for (const item of candidates) {
      if (pageResults.length >= 100) break;
      if (!selected.has(item.item.normalized_url)) {
        pageResults.push(item);
        selected.add(item.item.normalized_url);
      }
    }
    pageResults.sort((a, b) => b.item.quality_score - a.item.quality_score);

    let savedCount = 0;
    const rowsToInsert = pageResults.map((entry) => {
      const { target, item, publishedAt } = entry;
      const title = String(item.title || "Untitled source");
      const content = String(item.content || "");
      return {
        workspace_id: job.workspace_id,
        platform: target.platform,
        source_url: String(item.url),
        content_text: `${title}\n\n${content}`.slice(0, 8000),
        published_at: publishedAt,
        verification_status: "unreviewed",
        confidence: null,
        notes: "نتیجه از نمایه عمومی وب گردآوری شده است. امتیاز فقط میزان تطبیق با عبارت جست‌وجو را نشان می‌دهد و تأیید صحت محتوا نیست.",
        metadata: {
          title,
          search_query: query,
          expanded_query: String((item as any).expanded_query || pageQuery(query, target.platform, page)),
          search_page: page,
          public_identity: item.public_identity,
          relevance_score: Number(item.score) || null,
          nexus_quality_score: item.quality_score,
          geo_city: item.geo_city,
          geo_score: item.geo_score,
          geo_reason: item.geo_reason,
          entity_type: item.entity_type,
          entity_evidence: item.entity_evidence,
          relationship_evidence: item.relationship_evidence,
          source_kind: item.source_kind,
          discovery_role: item.source_kind === "news" && item.geo_score >= 55 && item.topic_score >= 35 && (item.entity_evidence || []).length >= 1 ? "local_news_discovery_lead" : (item as any).discovery_origin === "local_news_followup" ? "local_news_followup_result" : "direct_or_general_source",
          discovery_origin: (item as any).discovery_origin || null,
          discovery_lead_title: (item as any).discovery_lead_title || null,
          discovery_lead_url: (item as any).discovery_lead_url || null,
          evidence_level: item.evidence_level,
          topic_score: item.topic_score,
          entity_score: item.entity_score,
          matched_terms: item.matched_terms,
          relevance_reason: item.relevance_reason,
          date_source: publishedAt ? "Tavily supplied date" : null,
          collection_method: "Tavily public index; Groq command interpretation only with deterministic fallback; local news discovery leads and bounded fifth-slot social follow-up; URL-aware social source classification; internal NEXUS ranking",
          public_index_only: true,
          ranking_version: "nexus-v23.1-final-audit-news-followup-within-existing-query-budget",
          duplicate_check: "normalized_url_only_with_cross_platform_batch_url_dedup",
          pagination_method: "best_effort_query_variation_and_same_query_url_exclusion",
        },
        created_by: null,
      };
    });

    // Supabase bulk inserts reduce 100 sequential network round trips to at most
    // five bounded batches. Small batches keep payload size and edge-runtime work bounded.
    for (let offset = 0; offset < rowsToInsert.length; offset += 20) {
      const batch = rowsToInsert.slice(offset, offset + 20);
      const { error: insertError } = await supabase.from("osint_items").insert(batch);
      if (insertError) {
        insertFailureCount += batch.length;
        console.error("Could not save result batch:", insertError.message);
        continue;
      }
      for (const row of batch) {
        sourceCounts[row.platform].saved++;
        savedCount++;
      }
    }

    const requests = searchRuns.reduce((count, run) => count + run.queries_run, 0);
    const summary = `نوبت ${page}: ${savedCount} نتیجه ذخیره شد؛ ${rawHitCount} نتیجه خام از Tavily دریافت شد، ${uniqueCandidateCount} نامزد یکتا پس از رتبه‌بندی/تجمیع باقی ماند، ${duplicateCount} تکراری کنار گذاشته شد و ${insertFailureCount} خطای ذخیره‌سازی رخ داد. ${requests} درخواست Basic اجرا شد (تعداد نتیجه هر درخواست: ${searchRuns.flatMap(run => run.query_result_counts).join("/")}). نتایج نیازمند بررسی انسانی هستند.`;

    const { error: finishError } = await supabase
      .from("osint_jobs")
      .update({ status: "completed", result_summary: summary, error_message: null })
      .eq("id", jobId);
    if (finishError) throw finishError;

    return response({
      success: true,
      job_id: jobId,
      source_scope: scope,
      page,
      page_size: 100,
      max_results_per_request: 20,
      queries_per_platform: 5,
      local_news_followup: searchRuns.some(run => run.news_followup_used),
      found: foundCount,
      raw_hits: rawHitCount,
      unique_candidates: uniqueCandidateCount,
      saved: savedCount,
      insert_failures: insertFailureCount,
      duplicates_skipped: duplicateCount,
      source_counts: sourceCounts,
      query_result_counts: searchRuns.map(run => ({ platform: run.target.platform, counts: run.query_result_counts })),
      search_requests: requests,
      command_interpretation: { provider: commandParse.mode, entity_kind: interpretation.entityKind, intent: interpretation.intent, presence_format: interpretation.presenceFormat, search_terms: interpretation.searchTerms, fallback_reason: commandParse.reason || null },
      credits_used: totalCreditsUsed,
      ranking: "NEXUS relevance score 0-100; combines Tavily ranking, topic and title coverage, requested entity type, entity evidence, relationship evidence, query-specific business/activity focus, source classification and geographic evidence, including attributable address claims and city/county query aliases. Evidence caps reduce scores when identity, relationship or location is unsupported. Scores estimate relevance/evidence strength and are not proof of truth or verified identity.",
      pagination: {
        method: "best_effort_query_variation_and_same_query_url_exclusion",
        guaranteed_offset: false,
        note: "Tavily search does not provide guaranteed stable offset pagination. Later pages use alternate query wording and exclude previously saved normalized URLs only; similar titles on different URLs are retained as potentially distinct results. They may return fewer than 100 new results.",
      },
      summary,
      limitations: "Geographic matching extracts the requested locality and expands city/county wording as retrieval aliases (for example, city and county forms sharing the same locality name). It distinguishes explicit address/establishment claims from incidental mentions, hashtags, event venues and news references. A result without attributable locality evidence receives a low geographic score and is pushed down; a conflicting explicit address is strongly demoted. Alias expansion supports retrieval and does not assert administrative boundaries are identical. Instagram and Telegram results are limited to publicly indexed pages. Private accounts, private groups and non-indexed content are not accessible. Public handles are extracted only when explicitly present in result URLs; internal numeric IDs are not inferred. Each selected platform is queried up to five times with Basic search (up to 100 raw hits per platform before deduplication). V23.1 uses the first four query slots for broad retrieval, then reuses the fifth slot on selected Instagram/Telegram sources for a targeted search derived from a strongly local, topic-relevant web news lead when one exists; the total request/credit ceiling is unchanged. V22.3 adds English field-style headquarters extraction (including LinkedIn snippets) to the existing locality evidence checks. It optionally interprets each command once with Groq (Qwen 3.8 27B) for intent/entity/presence and retrieval synonyms; on missing key, timeout, quota, HTTP or parse failure it falls back to the original local parser. The AI does not search, inspect results, rank, change platform scope, locality extraction, pagination or persistence. V23.1 reuses the fifth existing query slot on each selected social platform for a targeted discovery query when a strongly local and topic-relevant web news lead exists; it does not add Tavily requests or credits. Local news leads and follow-up results are separately tagged and remain unverified. V20 query planning then varies locality wording and intent/platform terms across those five requests, applies a soft Persian-language ranking boost to Persian queries without filtering other languages, and reports actual credits when Tavily returns usage metadata. Multi-source missions can use up to 15 Basic requests. Search ranking estimates relevance and visible evidence strength; it does not prove factual accuracy, legal identity, employment or ownership. All matches require human verification. The system uses deterministic heuristics over publicly indexed snippets and does not have unrestricted access to private or non-indexed content.",
      providers: commandParse.mode === "groq" ? ["Groq (command interpretation only)", "Tavily"] : ["Tavily"],
    });
  } catch (error) {
    console.error("NEXUS search error:", error);
    const message = error instanceof Error ? error.message : "Unexpected error";

    if (supabase && jobId) {
      try {
        await supabase
          .from("osint_jobs")
          .update({ status: "failed", error_message: message.slice(0, 1000) })
          .eq("id", jobId);
      } catch (updateFailure) {
        console.error("Could not mark job failed:", updateFailure);
      }
    }

    return response({ error: message }, 500);
  }
});
