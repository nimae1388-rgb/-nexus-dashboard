import { createClient } from "npm:@supabase/supabase-js@2";

type Platform = "web" | "telegram" | "instagram";
type SearchTarget = {
  platform: Platform;
  prefix: string;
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

// Per-invocation bounded memoization: repeated normalization is one of the
// hottest CPU paths during ranking. The cache is local to this function worker
// and never changes matching rules or persisted data.
const NORMALIZED_TEXT_CACHE = new Map<string, string>();
const TERMS_CACHE = new Map<string, string[]>();
const TEXT_CACHE_LIMIT = 4096;

function rememberCache<K, V>(cache: Map<K, V>, key: K, value: V): V {
  if (cache.size >= TEXT_CACHE_LIMIT) cache.delete(cache.keys().next().value as K);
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
    .replace(/[۰-۹]/g, (digit) => "۰۱۲۳۴۵۶۷۸۹".indexOf(digit).toString())
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return rememberCache(NORMALIZED_TEXT_CACHE, value, normalized);
}

const STOP_WORDS = new Set([
  "از", "به", "با", "در", "برای", "روی", "تا", "که", "این", "آن", "یک", "و", "یا", "را", "های", "ها",
  "the", "and", "for", "with", "from", "into", "about", "this", "that", "are", "was", "were", "what", "where",
  "گزارش", "گزارشهای", "گزارشهای", "پیدا", "کن", "کنید", "بررسی", "بررسیکن", "بررسیکنید", "جستجو", "جستوجو",
  "محتوای", "عمومی", "منابع", "منبع", "صفحات", "صفحه", "بازه", "روز", "اخیر", "مرتبط", "درباره", "مورد", "موارد", "اطلاعات", "جمعآوری", "ثبت", "کنه",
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
type GeoContext = { place: string | null; aliases: string[]; kind: string | null };

function cleanPlace(value: string): string {
  const words = normalizeText(value)
    .replace(/^(?:شهرستان|شهر|محله|منطقه|استان)\s+/, "")
    .replace(/^(?:city|county|district|neighborhood|province)\s+/, "")
    .split(" ").filter(Boolean);
  const categoryWords = new Set(["باشگاه", "پیج", "پیجها", "صفحه", "صفحات", "فروشگاه", "شرکت", "اداره", "دانشگاه", "سازمان", "مراکز", "های", "ها"]);
  while (words.length > 1 && (STOP_WORDS.has(words[words.length - 1]) || categoryWords.has(words[words.length - 1]))) words.pop();
  return words.slice(0, 2).join(" ").trim();
}

function detectGeoContext(query: string): GeoContext {
  const q = normalizeText(query);
  // Recognize broad urban sectors such as «غرب تهران» and «شمال استان تهران».
  // This is phrase-based and does not depend on a fixed city dictionary.
  const regionalMatch = q.match(/(?:^|\s)(غرب|شرق|شمال|جنوب|مرکز)\s+(?:استان\s+)?([\p{L}]+)/u);
  if (regionalMatch?.[1] && regionalMatch?.[2]) {
    const direction = regionalMatch[1];
    const locality = regionalMatch[2];
    const place = `${direction} ${locality}`;
    const aliases = Array.from(new Set([place, `${direction} استان ${locality}`]));
    return { place, aliases, kind: "محدوده شهری" };
  }
  const englishRegionalMatch = q.match(/\b(west|east|north|south|central)\s+([a-z]+)/i);
  if (englishRegionalMatch?.[1] && englishRegionalMatch?.[2]) {
    const place = `${englishRegionalMatch[1].toLowerCase()} ${englishRegionalMatch[2].toLowerCase()}`;
    return { place, aliases: [place], kind: "urban sector" };
  }
  // Recognize explicit locality labels, including joined forms such as «شهرقدس».
  const patterns: Array<{ kind: string; regex: RegExp }> = [
    { kind: "شهرستان", regex: /شهرستان\s*([\p{L}]+)/u },
    { kind: "شهر", regex: /شهر\s*([\p{L}]+)/u },
    { kind: "محله", regex: /محله\s*([\p{L}]+)/u },
    { kind: "منطقه", regex: /منطقه\s*([\p{L}]+)/u },
    { kind: "استان", regex: /استان\s*([\p{L}]+)/u },
    { kind: "city", regex: /\b(?:city|county|district|neighborhood|province)\s+([a-z]+)/i },
  ];
  for (const entry of patterns) {
    const match = q.match(entry.regex);
    if (!match?.[1]) continue;
    const place = cleanPlace(match[1]);
    if (place.length < 2 || STOP_WORDS.has(place)) continue;
    const aliases = Array.from(new Set([place, `${entry.kind} ${place}`.trim(), `${entry.kind}${place}`]));
    return { place, aliases, kind: entry.kind };
  }
  return { place: null, aliases: [], kind: null };
}

function normalizedContains(haystack: string, needle: string): boolean {
  const h = ` ${normalizeText(haystack)} `;
  const n = ` ${normalizeText(needle)} `;
  return h.includes(n);
}

function explicitPlaceMentions(text: string): string[] {
  const normalized = normalizeText(text);
  const patterns = [
    /(?:غرب|شرق|شمال|جنوب|مرکز)\s+(?:استان\s+)?([\p{L}]+)/gu,
    /(?:شهرستان|شهر|محله|منطقه|استان)\s*([\p{L}]+)/gu,
    /(?:مستقر\s+در|واقع\s+در|قرار\s+دارد\s+در|located\s+in|based\s+in|branch\s+in|office\s+in)\s+([\p{L}]+)/giu,
    /(?:آدرس|نشانی)\s*(?:دفتر|شرکت|شعبه)?\s*[:：-]?\s*([\p{L}]+)/gu,
    /\b(?:city|county|district|neighborhood|province)\s+([a-z]+)/giu,
  ];
  const found: string[] = [];
  // Preserve the directional qualifier: «شرق تهران» must not be reduced to «تهران».
  for (const match of normalized.matchAll(/((?:غرب|شرق|شمال|جنوب|مرکز)\s+(?:استان\s+)?[\p{L}]+)/gu)) {
    const place = cleanPlace(match[1] || "");
    if (place.length >= 2 && !STOP_WORDS.has(place)) found.push(place);
  }
  for (const pattern of patterns) {
    for (const match of normalized.matchAll(pattern)) {
      const place = cleanPlace(match[1] || "");
      if (place.length >= 2 && !STOP_WORDS.has(place)) found.push(place);
    }
  }
  return Array.from(new Set(found));
}

function hasLocationCue(text: string, aliases: string[]): boolean {
  const normalized = normalizeText(text);
  const cues = [
    "آدرس", "نشانی", "مستقر", "واقع در", "شعبه", "دفتر", "located", "address", "based in", "branch", "office",
  ].map(normalizeText);
  for (const alias of aliases) {
    const place = normalizeText(alias);
    const placeIndex = normalized.indexOf(place);
    if (placeIndex < 0) continue;
    for (const cue of cues) {
      const cueIndex = normalized.indexOf(cue);
      if (cueIndex >= 0 && Math.abs(placeIndex - cueIndex) <= 85) return true;
    }
  }
  return false;
}

function geoAssessment(query: string, title: string, content: string): {
  city: string | null;
  score: number;
  mismatch: boolean;
  reason: string;
} {
  const geo = detectGeoContext(query);
  if (!geo.place) return { city: null, score: 50, mismatch: false, reason: "محدوده مکانی مشخصی از عبارت جست‌وجو استخراج نشد" };

  const titleMatch = geo.aliases.some(alias => normalizedContains(title, alias));
  const contentMatch = geo.aliases.some(alias => normalizedContains(content, alias));
  const titleLocationCue = hasLocationCue(title, geo.aliases);
  const contentLocationCue = hasLocationCue(content, geo.aliases);
  const explicitPlaces = explicitPlaceMentions(`${title} ${content}`);
  const conflictingPlaces = explicitPlaces.filter(place =>
    !geo.aliases.some(alias => normalizedContains(place, alias) || normalizedContains(alias, place))
  );
  const targetIsExplicitlyLocated = titleLocationCue || contentLocationCue;

  // An explicit different locality in a location field outweighs a casual mention
  // of the requested place elsewhere (e.g. hashtags, SEO text or a news reference).
  if (conflictingPlaces.length && !targetIsExplicitlyLocated) {
    return {
      city: geo.place,
      score: 0,
      mismatch: true,
      reason: `نشانه مکانی صریح دیگری دیده شد: ${conflictingPlaces.slice(0, 3).join("، ")}`,
    };
  }
  if (targetIsExplicitlyLocated) {
    return { city: geo.place, score: 95, mismatch: false, reason: `نشانه مکانی نزدیک به عبارت آدرس/موقعیت برای ${geo.place}` };
  }
  if (titleMatch) {
    return { city: geo.place, score: 60, mismatch: false, reason: `نام ${geo.place} در عنوان دیده شد؛ تعلق مکانی هنوز قطعی نیست` };
  }
  if (contentMatch) {
    return { city: geo.place, score: 30, mismatch: false, reason: `نام ${geo.place} فقط در متن نتیجه دیده شد؛ ممکن است اشاره غیرمکانی باشد` };
  }
  if (conflictingPlaces.length) {
    return { city: geo.place, score: 5, mismatch: true, reason: `محدوده درخواستی تأیید نشد و نشانه مکانی دیگری دیده شد: ${conflictingPlaces.slice(0, 3).join("، ")}` };
  }
  return { city: geo.place, score: 20, mismatch: false, reason: `مدرک مکانی کافی برای ${geo.place} در عنوان یا متن نتیجه وجود ندارد` };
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

function buildQueryPlan(query: string, platform: Platform, page: number): string[] {
  const base = pageQuery(query, platform, page).trim();
  const terms = getTerms(query);
  const compact = terms.slice(0, 12).join(" ");
  const midpoint = Math.max(2, Math.ceil(terms.length / 2));
  const firstHalf = terms.slice(0, midpoint).join(" ");
  const secondHalf = terms.slice(midpoint).join(" ");
  const geo = detectGeoContext(query);
  const geoSuffix = geo.place ? ` "${geo.place}"` : "";
  const candidates = [
    `${base}${geoSuffix}`,
    `"${base}"${geoSuffix}`,
    compact ? `${base} ${compact}${geoSuffix}` : `${base}${geoSuffix}`,
    firstHalf ? `${firstHalf} ${base}${geoSuffix}` : `${base}${geoSuffix}`,
    secondHalf ? `${base} ${secondHalf}${geoSuffix}` : `${base}${geoSuffix}`,
  ];
  return Array.from(new Set(candidates.map(x => x.replace(/\s+/g, " ").trim()).filter(Boolean))).slice(0, 5);
}

function titleSimilarity(a: string, b: string): number {
  const left = new Set(getTerms(a));
  const right = new Set(getTerms(b));
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const term of left) if (right.has(term)) overlap++;
  return overlap / Math.max(left.size, right.size);
}

type QueryIntent =
  | "company" | "person" | "job_listing" | "job_holder" | "organization"
  | "place" | "service" | "activity" | "gym" | "education" | "event"
  | "social_page" | "none";

function hasAnyTerm(text: string, terms: string[]): boolean {
  return terms.some((term) => normalizedContains(text, term));
}

// Parse the requested subject before ranking results. Order matters: an explicit
// vacancy query must not be mistaken for a search for people who hold that job.
function detectQueryIntent(query: string): QueryIntent {
  const q = normalizeText(query);
  if (hasAnyTerm(q, ["آگهی استخدام", "فرصت شغلی", "استخدام", "جذب نیرو", "نیروی مورد نیاز", "کاریابی", "ارسال رزومه", "job opening", "job vacancy", "hiring"])) return "job_listing";
  if (hasAnyTerm(q, ["افراد شاغل", "کارکنان", "کارمندان", "پرسنل", "شاغلین", "شاغلان", "نیروی انسانی فعال", "کارکنان فعلی", "people working", "employees working"])) return "job_holder";
  if (hasAnyTerm(q, ["فعالیت", "حوزه فعالیت", "زمینه فعالیت", "پروژه های اجرا", "سوابق اجرایی", "عملکرد", "چه کار می کند", "what does", "activities", "operations"])) return "activity";
  if (hasAnyTerm(q, ["شرکت", "شرکتها", "شرکتهای", "کسب و کار", "استارتاپ", "کارخانه", "تولیدکننده", "برند", "business", "company", "startup", "manufacturer"])) return "company";
  if (hasAnyTerm(q, ["متخصص", "متخصصان", "پژوهشگر", "پژوهشگران", "مهندس", "مهندسان", "افراد", "اشخاص", "شخص", "مدیرعامل", "مدیران", "رزومه", "پروفایل فردی", "کارشناس", "کارشناسان", "person", "expert", "engineer", "researcher"])) return "person";
  if (hasAnyTerm(q, ["باشگاه", "بدنسازی", "فیتنس", "سالن ورزشی", "gym", "fitness club"])) return "gym";
  if (hasAnyTerm(q, ["سازمان", "موسسه", "مؤسسه", "انجمن", "نهاد", "بنیاد", "اتحادیه", "مرکز", "اداره", "organization", "association", "institute"])) return "organization";
  if (hasAnyTerm(q, ["آموزشگاه", "دانشگاه", "مدرسه", "دوره آموزشی", "کلاس آموزشی", "آموزش", "training", "course", "university", "school"])) return "education";
  if (hasAnyTerm(q, ["رویداد", "نمایشگاه", "همایش", "کنفرانس", "وبینار", "کارگاه", "سمینار", "event", "conference", "exhibition", "webinar"])) return "event";
  if (hasAnyTerm(q, ["پیج", "صفحه", "کانال", "اکانت", "پروفایل", "صفحه اینستاگرام", "کانال تلگرام", "instagram page", "telegram channel"])) return "social_page";
  if (hasAnyTerm(q, ["خدمات", "سرویس", "ارائه دهنده", "ارائه خدمات", "service provider", "services"])) return "service";
  if (hasAnyTerm(q, ["مکان", "موقعیت", "آدرس", "نشانی", "محدوده", "نقاط", "locations", "places", "address"])) return "place";
  return "none";
}

function assessIntent(intent: QueryIntent, title: string, content: string, platform: Platform): { score: number; reason: string } {
  const t = normalizeText(title);
  const c = normalizeText(content);
  const text = `${t} ${c}`;
  if (intent === "none") return { score: 60, reason: "نوع نتیجه در عبارت جست‌وجو به‌طور مشخص تعیین نشده" };

  const count = (terms: string[], source = text) => terms.filter(term => normalizedContains(source, term)).length;
  const titleCount = (terms: string[]) => count(terms, t);
  const bodyCount = (terms: string[]) => count(terms, c);

  const hiring = ["آگهی استخدام", "فرصت شغلی", "استخدام", "جذب نیرو", "نیروی مورد نیاز", "ارسال رزومه", "حقوق و مزایا", "شرح وظایف", "کاریابی", "job opening", "we are hiring"];
  const training = ["دوره آموزشی", "ثبت نام دوره", "آموزشگاه", "کلاس آموزشی", "سرفصل دوره", "شهریه", "ثبت نام", "training course", "enroll now"];
  const event = ["نمایشگاه", "همایش", "وبینار", "کنفرانس", "رویداد", "کارگاه", "ثبت نام رویداد", "exhibition", "conference", "webinar"];
  const profile = ["رزومه", "درباره من", "سوابق کاری", "تجربه کاری", "پروفایل شخصی", "نمونه کار", "نمونهکار", "portfolio", "linkedin", "github", "researchgate", "orcid"];
  const roles = ["متخصص", "مهندس", "پژوهشگر", "محقق", "توسعه دهنده", "برنامه نویس", "کارشناس", "مدیر فنی", "استاد", "عضو هیئت علمی", "developer", "engineer", "researcher", "data scientist"];
  const companyProof = ["درباره شرکت", "تماس با ما", "شماره ثبت", "مسئولیت محدود", "سهامی", "محصولات", "خط تولید", "کارخانه", "شرکت", "company", "about us", "our team", "our products"];
  const organizationProof = ["انجمن", "سازمان", "موسسه", "بنیاد", "اتحادیه", "دبیرخانه", "اعضا", "هیئت مدیره", "organization", "association", "institute"];
  const addressProof = ["آدرس", "نشانی", "مستقر در", "واقع در", "شعبه", "دفتر", "located in", "based in", "address", "branch", "office"];
  const workProof = ["پروژه اجرا", "پروژه های اجرا شده", "پروژه های انجام شده", "نمونه پروژه", "سوابق اجرایی", "فعالیت های انجام شده", "خدمات ارائه شده", "محصول تولیدی", "محصولات تولیدی", "مشتریان", "قرارداد", "فعالیت می کند", "ارائه می دهد", "تجربه عملی", "implemented", "delivered", "portfolio", "case study"];
  const serviceProof = ["خدمات", "سرویس", "ارائه خدمات", "مشاوره", "پشتیبانی", "طراحی", "تولید", "تعمیر", "فروش", "service", "consulting", "support"];

  let score = 45;
  let reason = "";
  switch (intent) {
    case "person": {
      const pTitle = titleCount(profile), pBody = bodyCount(profile);
      const rTitle = titleCount(roles), rBody = bodyCount(roles);
      const wBody = bodyCount(workProof);
      const distract = titleCount([...hiring, ...training, ...event]) * 2 + bodyCount([...hiring, ...training, ...event]);
      score = 18 + (pTitle ? 28 : pBody ? 16 : 0) + (rTitle ? 25 : rBody ? 14 : 0) + Math.min(18, wBody * 6) - Math.min(70, distract * 13);
      if (platform !== "web" && pTitle && rTitle) score += 5;
      reason = "هویت فردی، عنوان تخصصی و شواهد سابقه یا کار حرفه‌ای";
      break;
    }
    case "job_holder": {
      const p = titleCount([...profile, "پروفایل", "رزومه", "سوابق کاری"]) + bodyCount(profile);
      const r = titleCount([...roles, "برنامه نویس", "تحلیلگر", "کارشناس", "مدیر", "طراح"]) + bodyCount([...roles, "برنامه نویس", "تحلیلگر", "کارشناس", "مدیر", "طراح"]);
      const employed = count(["مشغول به کار", "شاغل در", "فعال در شرکت", "عضو تیم", "همکاری با", "کارشناس شرکت", "کار می کند در", "فعالیت حرفه ای در", "currently working", "works at", "employed by"]);
      const distract = titleCount(hiring) * 2 + bodyCount(hiring);
      score = 20 + Math.min(30, p * 10) + Math.min(30, r * 10) + Math.min(30, employed * 15) - Math.min(65, distract * 16);
      reason = "شواهد فرد شاغل و رابطه کاری؛ نه صرفاً آگهی استخدام";
      break;
    }
    case "job_listing": {
      const hTitle = titleCount(hiring), hBody = bodyCount(hiring);
      const employer = count(["استخدام می کند", "جذب نیرو", "ارسال رزومه", "فرصت همکاری", "شرایط احراز", "job description", "apply now", "we are hiring"]);
      const profileOnly = titleCount(profile);
      score = 15 + Math.min(45, hTitle * 22 + hBody * 8) + Math.min(25, employer * 10) - Math.min(35, profileOnly * 12);
      reason = "نشانه‌های واقعی جذب نیرو و آگهی شغلی";
      break;
    }
    case "company": {
      const proof = titleCount(companyProof) * 2 + bodyCount(companyProof);
      const distract = titleCount([...training, ...event, ...hiring]) * 2 + bodyCount([...training, ...event, ...hiring]);
      score = 20 + Math.min(65, proof * 10) - Math.min(60, distract * 12);
      reason = "نشانه‌های هویت و فعالیت یک کسب‌وکار؛ در برابر خبر، دوره و آگهی";
      break;
    }
    case "organization": {
      const proof = titleCount(organizationProof) * 2 + bodyCount(organizationProof);
      const distract = titleCount([...training, ...event, ...hiring]) * 2 + bodyCount([...training, ...event, ...hiring]);
      score = 20 + Math.min(65, proof * 10) - Math.min(55, distract * 11);
      reason = "نشانه‌های هویت نهادی، اعضا و ساختار سازمانی";
      break;
    }
    case "place": {
      const proof = titleCount(addressProof) * 2 + bodyCount(addressProof);
      score = 25 + Math.min(70, proof * 14);
      reason = "شواهد نشانی، استقرار یا موقعیت مکانی";
      break;
    }
    case "service": {
      const proof = titleCount(serviceProof) * 2 + bodyCount(serviceProof);
      const distract = titleCount(event) + titleCount(training);
      score = 20 + Math.min(70, proof * 9) - Math.min(40, distract * 12);
      reason = "شواهد ارائه واقعی خدمت یا سرویس";
      break;
    }
    case "activity": {
      const proof = titleCount(workProof) * 2 + bodyCount(workProof);
      const distract = titleCount([...event, ...training]) * 2;
      score = 20 + Math.min(70, proof * 10) - Math.min(45, distract * 12);
      reason = "شواهد انجام فعالیت یا پروژه؛ نه صرفاً اشاره خبری یا آموزشی";
      break;
    }
    case "gym": {
      const proof = titleCount(["باشگاه", "بدنسازی", "فیتنس", "سالن ورزشی"]) * 2 + bodyCount(["عضویت", "سانس تمرین", "مربی", "تجهیزات ورزشی", "باشگاه", "بدنسازی"]);
      score = 20 + Math.min(75, proof * 12) - Math.min(35, titleCount([...training, ...event]) * 10);
      reason = "نشانه‌های خود باشگاه و خدمات ورزشی";
      break;
    }
    case "education": {
      const proof = titleCount(["آموزشگاه", "دانشگاه", "مدرسه", "دوره آموزشی", "ثبت نام", "سرفصل"]) * 2 + bodyCount(["مدرس", "کلاس", "آموزشگاه", "دانشگاه", "سرفصل", "شهریه"]);
      score = 20 + Math.min(75, proof * 11) - Math.min(30, titleCount(event) * 8);
      reason = "نشانه‌های ارائه‌دهنده آموزش یا دوره آموزشی";
      break;
    }
    case "event": {
      const proof = titleCount(event) * 2 + bodyCount([...event, "تاریخ برگزاری", "محل برگزاری", "ثبت نام"]);
      score = 20 + Math.min(75, proof * 12);
      reason = "نشانه‌های رویداد واقعی، زمان یا محل برگزاری";
      break;
    }
    case "social_page": {
      const hasPlatformIdentity = platform !== "web";
      const pageSignals = count(["instagram.com", "t.me", "کانال", "پیج", "صفحه رسمی", "دنبال کنید", "پست", "استوری"]);
      score = hasPlatformIdentity ? 55 + Math.min(40, pageSignals * 8) : 30 + Math.min(35, pageSignals * 7);
      reason = "نشانه‌های هویت صفحه یا کانال عمومی";
      break;
    }
  }
  score = Math.max(0, Math.min(100, Math.round(score)));
  return { score, reason: `${reason}: ${score}/100` };
}

function containsTerm(text: string, term: string): boolean {
  return normalizedContains(text, term);
}

function scoreResult(
  query: string,
  queryTerms: string[],
  item: TavilyResult,
  platform: Platform,
): RankedResult | null {
  if (!item.url) return null;
  const normalizedUrl = normalizeUrl(String(item.url));
  if (!normalizedUrl) return null;

  const title = String(item.title || "");
  const content = String(item.content || "");
  const normalizedTitle = normalizeText(title);
  const normalizedContent = normalizeText(content);
  const combined = `${normalizedTitle} ${normalizedContent}`;
  // Token-boundary matching prevents short words from matching inside unrelated words.
  const matchedTerms = queryTerms.filter((term) => containsTerm(combined, term));
  const titleMatches = queryTerms.filter((term) => containsTerm(normalizedTitle, term));
  const termCoverage = queryTerms.length ? matchedTerms.length / queryTerms.length : 0;
  const titleCoverage = queryTerms.length ? titleMatches.length / queryTerms.length : 0;
  const tavilyScore = Math.max(0, Math.min(1, Number(item.score) || 0));
  const normalizedQuery = normalizeText(query);
  const exactPhraseMatch = normalizedQuery.length >= 5 && normalizedContains(combined, normalizedQuery);

  const baseScore = Math.min(
    1,
    (tavilyScore * 0.30) +
      (termCoverage * 0.30) +
      (titleCoverage * 0.25) +
      (exactPhraseMatch ? 0.15 : 0),
  );
  const geo = geoAssessment(query, title, content);
  const hasGeoTarget = Boolean(detectGeoContext(query).place);
  const intent = assessIntent(detectQueryIntent(query), title, content, platform);
  // Relevance is a ranking estimate: topic, requested entity type and locality all matter.
  const qualityScore = Math.round(100 * (
    (baseScore * (hasGeoTarget ? 0.40 : 0.55)) +
    (intent.score / 100) * 0.25 +
    (hasGeoTarget ? (geo.score / 100) * 0.35 : 0.20)
  ));

  const reasons: string[] = [];
  if (tavilyScore > 0) reasons.push("امتیاز ارتباط موتور جست‌وجو");
  if (matchedTerms.length) reasons.push(`تطبیق ${matchedTerms.length} واژه از ${queryTerms.length} واژه کلیدی`);
  if (titleMatches.length) reasons.push("وجود واژه‌های جست‌وجو در عنوان");
  if (exactPhraseMatch) reasons.push("تطبیق عبارت کامل");
  reasons.push(intent.reason);

  return {
    ...item,
    provider: "Tavily public index",
    normalized_url: normalizedUrl,
    quality_score: qualityScore,
    matched_terms: matchedTerms,
    relevance_reason: [...reasons, ...(hasGeoTarget ? [geo.reason] : [])].join("؛ ") ||
      "ارتباط صرفاً بر اساس رتبه موتور جست‌وجو؛ نیازمند بررسی انسانی",
    geo_score: geo.score,
    geo_city: geo.city,
    geo_reason: geo.reason,
    public_identity: extractPublicIdentity(String(item.url), platform),
  };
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
      telegram: [{ platform: "telegram", prefix: "site:t.me ", label: "تلگرام عمومی" }],
      instagram: [{ platform: "instagram", prefix: "site:instagram.com ", label: "اینستاگرام عمومی" }],
      multi: [
        { platform: "web", prefix: "", label: "وب" },
        { platform: "telegram", prefix: "site:t.me ", label: "تلگرام عمومی" },
        { platform: "instagram", prefix: "site:instagram.com ", label: "اینستاگرام عمومی" },
      ],
    };

    const targets = scopeConfig[scope];
    if (!targets) {
      return response({ error: `Unsupported source_scope: ${scope}. Use web, telegram, instagram, or multi.` }, 400);
    }

    const query = String(job.command || "").trim().slice(0, 1000);
    if (!query) return response({ error: "The search command is empty" }, 400);
    const queryTerms = getTerms(query);

    const { error: updateError } = await supabase
      .from("osint_jobs")
      .update({ status: "running", error_message: null })
      .eq("id", jobId);
    if (updateError) throw updateError;

    // Five Basic searches per selected source: a base query, exact phrase,
    // keyword-focused query, and two term-focused variants. Each call returns <=20.
    const searchRuns = await Promise.all(targets.map(async (target) => {
      const queryPlan = buildQueryPlan(query, target.platform, page);
      const allResults: RankedResult[] = [];
      for (const expandedQuery of queryPlan) {
        const scopedQuery = `${target.prefix}${expandedQuery}`.trim();
        const tavilyResponse = await fetch("https://api.tavily.com/search", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${tavilyKey}`,
          },
          body: JSON.stringify({
            query: scopedQuery,
            search_depth: "basic",
            topic: "general",
            max_results: 20,
            include_answer: false,
            include_raw_content: false,
          }),
        });
        if (!tavilyResponse.ok) {
          const detail = await tavilyResponse.text();
          throw new Error(`Tavily search failed (${tavilyResponse.status}): ${detail.slice(0, 220)}`);
        }
        const data = await tavilyResponse.json();
        for (const rawItem of (Array.isArray(data.results) ? data.results : []) as TavilyResult[]) {
          const ranked = scoreResult(query, queryTerms, rawItem, target.platform);
          if (!ranked) continue;
          // Strongly reject a result whose title explicitly points to a different city.
          if (ranked.geo_city && ranked.geo_score === 0) continue;
          try {
            const parsed = new URL(ranked.normalized_url);
            const host = parsed.hostname.toLowerCase();
            if (target.platform === "telegram" && !(host === "t.me" || host.endsWith(".t.me"))) continue;
            if (target.platform === "instagram" && !(host === "instagram.com" || host.endsWith(".instagram.com"))) continue;
            allResults.push({ ...ranked, expanded_query: expandedQuery } as RankedResult);
          } catch { /* Ignore malformed URLs. */ }
        }
      }

      // Deduplicate by normalized URL, then by near-identical titles.
      const unique = new Map<string, RankedResult>();
      const titleWinners: RankedResult[] = [];
      for (const ranked of allResults.sort((a, b) => b.quality_score - a.quality_score)) {
        if (unique.has(ranked.normalized_url)) continue;
        const title = String(ranked.title || "");
        if (title && titleWinners.some(old => titleSimilarity(title, String(old.title || "")) >= 0.92)) continue;
        unique.set(ranked.normalized_url, ranked);
        if (title) titleWinners.push(ranked);
      }
      return {
        target,
        expanded_query: queryPlan[0] || query,
        results: Array.from(unique.values()).sort((a, b) => b.quality_score - a.quality_score),
        candidates: unique.size,
        queries_run: queryPlan.length,
      };
    }));

    let foundCount = 0;
    let duplicateCount = 0;
    const sourceCounts: Record<string, { found: number; saved: number; duplicates: number }> = {};
    const candidates: Array<{ target: SearchTarget; item: RankedResult; publishedAt: string | null }> = [];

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
      const previousTitles: string[] = [];
      for (const row of previousRows || []) {
        const normalized = row.source_url ? normalizeUrl(String(row.source_url)) : null;
        if (normalized) existingUrls.add(normalized);
        const oldTitle = String(row.metadata?.title || "");
        if (oldTitle) previousTitles.push(oldTitle);
      }

      for (const item of run.results) {
        foundCount++;
        sourceCounts[run.target.platform].found++;
        const itemTitle = String(item.title || "");
        const nearPrevious = itemTitle && previousTitles.some(old => titleSimilarity(itemTitle, old) >= 0.92);
        if (existingUrls.has(item.normalized_url) || nearPrevious) {
          duplicateCount++;
          sourceCounts[run.target.platform].duplicates++;
          continue;
        }

        let publishedAt: string | null = null;
        if (item.published_date) {
          const parsedDate = new Date(String(item.published_date));
          if (!Number.isNaN(parsedDate.getTime())) publishedAt = parsedDate.toISOString();
        }

        candidates.push({ target: run.target, item, publishedAt });
        existingUrls.add(item.normalized_url);
        if (itemTitle) previousTitles.push(itemTitle);
      }
    }

    // Aim for up to 100 new records per mission. First reserve a fair share
    // for each selected platform, then fill remaining places by relevance.
    candidates.sort((a, b) => b.item.quality_score - a.item.quality_score);
    const perSourceCap = Math.ceil(100 / targets.length);
    const pageResults: typeof candidates = [];
    const selected = new Set<string>();
    for (const target of targets) {
      const sourceItems = candidates.filter(x => x.target.platform === target.platform).slice(0, perSourceCap);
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
    for (const entry of pageResults) {
      const { target, item, publishedAt } = entry;
      const title = String(item.title || "Untitled source");
      const content = String(item.content || "");

      const { error: insertError } = await supabase.from("osint_items").insert({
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
          matched_terms: item.matched_terms,
          relevance_reason: item.relevance_reason,
          date_source: publishedAt ? "Tavily supplied date" : null,
          collection_method: "Tavily basic public index; up to five targeted queries per platform + NEXUS topical, entity-type and relationship-evidence ranking",
          public_index_only: true,
          ranking_version: "nexus-relevance-v8-general-entity-relationship-cpu-optimized",
          duplicate_check: "normalized_url_and_near_identical_title",
          pagination_method: "best_effort_query_variation_and_same_query_url_exclusion",
        },
        created_by: null,
      });

      if (insertError) {
        console.error("Could not save result:", insertError.message);
        continue;
      }

      sourceCounts[target.platform].saved++;
      savedCount++;
    }

    const requests = searchRuns.reduce((count, run) => count + run.queries_run, 0);
    const summary = `نوبت ${page}: ${savedCount} نتیجه جدید از حداکثر ۱۰۰ مورد ذخیره شد؛ ${duplicateCount} مورد تکراری یا بسیار مشابه کنار گذاشته شد. ${requests} درخواست جست‌وجوی Basic اجرا شد. نتایج بر اساس ارتباط رتبه‌بندی شده‌اند و نیازمند بررسی انسانی هستند.`;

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
      found: foundCount,
      saved: savedCount,
      duplicates_skipped: duplicateCount,
      source_counts: sourceCounts,
      search_requests: requests,
      ranking: "NEXUS relevance score 0-100; combines Tavily ranking, token-boundary keyword coverage, title coverage, exact phrase, requested entity-type and relationship signals (person, company, organization, job listing, job holder, place, service, activity, education, event, gym and social page) and generic location evidence including broad urban sectors. Weighting: with a location target, topic 40%, entity/relationship 25%, location 35%; without a location target, topic 55%, entity/relationship 25%, baseline 20%. It is not a truth/confidence score.",
      pagination: {
        method: "best_effort_query_variation_and_same_query_url_exclusion",
        guaranteed_offset: false,
        note: "Tavily search does not provide guaranteed stable offset pagination. Later pages use alternate query wording and exclude previously saved URLs and near-identical titles; they may return fewer than 100 new results.",
      },
      summary,
      limitations: "Geographic matching does not rely on a fixed list of cities or hard-coded exclusions. It extracts locality labels (such as city, county, neighborhood, district, province and broad urban sectors such as west/east/north/south/central) from the search phrase. A place-name mention alone is weak evidence; explicit location cues receive higher weight. Conflicting explicit locality labels are demoted or excluded, while uncertain results are marked as unconfirmed rather than assumed local. Instagram and Telegram results are limited to publicly indexed pages. Private accounts, private groups and non-indexed content are not accessible. Public handles are extracted only when explicitly present in result URLs; internal numeric IDs are not inferred. Each selected platform is queried up to five times with Basic search (up to 100 raw hits per platform before deduplication). Multi-source missions can use up to 15 Basic requests. Search ranking estimates relevance and evidence type, not factual accuracy or verified identity.",
      providers: ["Tavily"],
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
