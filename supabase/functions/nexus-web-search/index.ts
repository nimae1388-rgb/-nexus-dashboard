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

function normalizeText(value: string): string {
  return value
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
}

const STOP_WORDS = new Set([
  "از", "به", "با", "در", "برای", "روی", "تا", "که", "این", "آن", "یک", "و", "یا", "را", "های", "ها",
  "the", "and", "for", "with", "from", "into", "about", "this", "that", "are", "was", "were", "what", "where",
  "گزارش", "گزارشهای", "گزارشهای", "پیدا", "کن", "کنید", "بررسی", "بررسیکن", "بررسیکنید", "جستجو", "جستوجو",
  "محتوای", "عمومی", "منابع", "منبع", "صفحات", "صفحه", "بازه", "روز", "اخیر", "مرتبط", "درباره", "مورد", "موارد", "اطلاعات", "جمعآوری", "ثبت", "کنه",
]);

function getTerms(value: string): string[] {
  return Array.from(new Set(
    normalizeText(value)
      .split(" ")
      .filter((term) => term.length >= 2 && !STOP_WORDS.has(term)),
  )).slice(0, 24);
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

type QueryIntent = "company" | "person" | "organization" | "gym" | "education" | "event" | "social_page" | "none";

function hasAnyTerm(text: string, terms: string[]): boolean {
  return terms.some((term) => normalizedContains(text, term));
}

function detectQueryIntent(query: string): QueryIntent {
  const q = normalizeText(query);
  if (hasAnyTerm(q, ["شرکت", "شرکتها", "شرکتهای", "کسب و کار", "استارتاپ", "کارخانه", "تولیدکننده"])) return "company";
  if (hasAnyTerm(q, ["متخصص", "متخصصان", "پژوهشگر", "پژوهشگران", "مهندس", "مهندسان", "افراد", "اشخاص", "مدیرعامل", "مدیران", "رزومه"])) return "person";
  if (hasAnyTerm(q, ["باشگاه", "بدنسازی", "فیتنس", "سالن ورزشی"])) return "gym";
  if (hasAnyTerm(q, ["سازمان", "موسسه", "مؤسسه", "انجمن", "نهاد", "بنیاد", "اتحادیه"])) return "organization";
  if (hasAnyTerm(q, ["آموزشگاه", "دانشگاه", "مدرسه", "دوره آموزشی", "کلاس آموزشی"])) return "education";
  if (hasAnyTerm(q, ["رویداد", "نمایشگاه", "همایش", "کنفرانس", "وبینار", "کارگاه"])) return "event";
  if (hasAnyTerm(q, ["پیج", "صفحه", "کانال", "اکانت", "پروفایل"])) return "social_page";
  return "none";
}

function assessIntent(intent: QueryIntent, title: string, content: string, platform: Platform): { score: number; reason: string } {
  const normalizedTitle = normalizeText(title);
  const normalizedContent = normalizeText(content);
  const text = `${normalizedTitle} ${normalizedContent}`;
  if (intent === "none") return { score: 60, reason: "نوع موجودیت مشخصی در عبارت جست‌وجو تعیین نشده" };

  // Person searches need evidence of an actual individual and their professional work,
  // not merely pages that discuss experts, advertise courses or list vacancies.
  if (intent === "person") {
    const identitySignals = [
      "linkedin", "github", "researchgate", "orcid", "رزومه", "پروفایل شخصی",
      "درباره من", "سوابق کاری", "تجربه کاری", "نمونه کار", "نمونهکار", "پروژه های من",
      "پروژههای من", "مقالات من", "انتشارات", "portfolio", "personal website",
    ];
    const roleSignals = [
      "متخصص", "مهندس", "پژوهشگر", "محقق", "توسعه دهنده", "برنامه نویس",
      "دانشمند داده", "تحلیلگر داده", "مدیر فنی", "استاد", "عضو هیئت علمی",
      "ai engineer", "machine learning engineer", "data scientist", "researcher",
      "developer", "computer vision", "deep learning", "nlp",
    ];
    const workSignals = [
      "پروژه", "مقاله علمی", "مقاله پژوهشی", "انتشار مقاله", "تالیف", "تألیف",
      "سوابق پژوهشی", "تجربه حرفه ای", "مهارت های فنی", "مهارتهای فنی",
      "github.com", "linkedin.com", "researchgate.net", "orcid.org",
    ];
    const distractorSignals = [
      "دوره آموزشی", "ثبت نام دوره", "آموزشگاه", "کلاس آموزشی", "آموزش هوش مصنوعی",
      "آگهی استخدام", "فرصت شغلی", "استخدام فوری", "ارسال رزومه برای استخدام",
      "کاریابی", "حقوق و مزایا", "شرح وظایف", "نیروی مورد نیاز", "کارآموزی",
      "فهرست شرکت", "شرکت های برتر", "نمایشگاه", "همایش", "وبینار", "کنفرانس",
      "اخبار", "خبرگزاری", "رویداد", "ثبت نام کارگاه",
    ];
    const identityTitle = identitySignals.filter(term => normalizedContains(normalizedTitle, term)).length;
    const identityBody = identitySignals.filter(term => normalizedContains(normalizedContent, term)).length;
    const roleTitle = roleSignals.filter(term => normalizedContains(normalizedTitle, term)).length;
    const roleBody = roleSignals.filter(term => normalizedContains(normalizedContent, term)).length;
    const workBody = workSignals.filter(term => normalizedContains(normalizedContent, term)).length;
    const distractorTitle = distractorSignals.filter(term => normalizedContains(normalizedTitle, term)).length;
    const distractorBody = distractorSignals.filter(term => normalizedContains(normalizedContent, term)).length;

    let score = 20;
    if (identityTitle > 0) score += 32;
    else if (identityBody > 0) score += 18;
    if (roleTitle > 0) score += 25;
    else if (roleBody > 0) score += 15;
    if (workBody > 0) score += Math.min(15, workBody * 5);
    // Search-result titles are stronger evidence of page purpose than incidental body mentions.
    score -= Math.min(65, distractorTitle * 28 + distractorBody * 9);
    if (platform !== "web" && (identityTitle > 0 || roleTitle > 0)) score += 5;
    score = Math.max(0, Math.min(100, score));

    let reason = `نشانه‌های هویت حرفه‌ای فرد: ${score}/100`;
    if (distractorTitle || distractorBody) reason += `؛ ${distractorTitle + distractorBody} نشانه محتوای حاشیه‌ای مانند آگهی/آموزش/رویداد`;
    if (!identityTitle && !identityBody) reason += "؛ نشانه مستقل پروفایل فردی ضعیف است";
    return { score, reason };
  }

  const signals: Record<Exclude<QueryIntent, "none" | "person">, string[]> = {
    company: ["شرکت", "کسب و کار", "استارتاپ", "کارخانه", "محصول", "خدمات", "تولید", "توسعه", "تیم فنی", "درباره ما", "تماس با ما", "شماره ثبت", "مسئولیت محدود", "سهامی"],
    organization: ["سازمان", "موسسه", "مؤسسه", "انجمن", "نهاد", "بنیاد", "اتحادیه", "مرکز", "دبیرخانه"],
    gym: ["باشگاه", "بدنسازی", "فیتنس", "سالن ورزشی", "مربی", "عضویت", "سانس تمرین", "تجهیزات ورزشی"],
    education: ["آموزشگاه", "دانشگاه", "مدرسه", "دوره آموزشی", "ثبت نام", "سرفصل", "مدرس", "کلاس"],
    event: ["رویداد", "نمایشگاه", "همایش", "کنفرانس", "وبینار", "کارگاه", "ثبت نام رویداد", "سخنران"],
    social_page: ["instagram.com", "t.me", "کانال", "پیج", "صفحه رسمی", "دنبال کنید", "پست", "استوری"],
  };
  const matches = signals[intent].filter((term) => normalizedContains(text, term)).length;
  const explicit = signals[intent].slice(0, 7).some((term) => normalizedContains(normalizedTitle, term));
  const distractors: Record<string, string[]> = {
    company: ["خبر", "اخبار", "نمایشگاه", "همایش", "وبینار", "دوره آموزشی", "آموزشگاه", "استخدام", "آگهی استخدام"],
    organization: ["خبر", "آگهی", "دوره آموزشی"],
    gym: ["خبر", "مقاله", "دوره آموزشی", "آموزشگاه"],
    education: ["خبر", "نمایشگاه", "استخدام"],
    event: ["شرکت", "محصول", "خدمات"],
    social_page: [],
  };
  const distractorMatches = distractors[intent].filter((term) => normalizedContains(normalizedTitle, term)).length;
  let score = matches === 0 ? 25 : Math.min(95, 35 + matches * 12);
  if (explicit) score = Math.max(score, 82);
  if (distractorMatches && matches < 3) score = Math.max(5, score - distractorMatches * 24);
  if (intent === "social_page") {
    const hasIdentity = platform !== "web";
    score = hasIdentity ? Math.max(score, 75) : Math.min(score, 65);
  }
  return {
    score: Math.max(0, Math.min(100, score)),
    reason: `تطبیق نوع نتیجه با هدف جست‌وجو: ${score}/100`,
  };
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
    (baseScore * (hasGeoTarget ? 0.50 : 0.70)) +
    (intent.score / 100) * 0.15 +
    (hasGeoTarget ? (geo.score / 100) * 0.35 : 0.15)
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
          collection_method: "Tavily basic public index; up to five targeted queries per platform + NEXUS topical relevance and generic location-evidence ranking",
          public_index_only: true,
          ranking_version: "nexus-relevance-v7-person-profile-regional-geo",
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
      ranking: "NEXUS relevance score 0-100; combines Tavily ranking, token-boundary keyword coverage, title coverage, exact phrase, requested entity-type signals (including individual-profile evidence for person searches) and generic location evidence including broad urban sectors. It is not a truth/confidence score.",
      pagination: {
        method: "best_effort_query_variation_and_same_query_url_exclusion",
        guaranteed_offset: false,
        note: "Tavily search does not provide guaranteed stable offset pagination. Later pages use alternate query wording and exclude previously saved URLs and near-identical titles; they may return fewer than 100 new results.",
      },
      summary,
      limitations: "Geographic matching does not rely on a fixed list of cities or hard-coded exclusions. It extracts locality labels (such as city, county, neighborhood, district, province and broad urban sectors such as west/east/north/south/central) from the search phrase. A place-name mention alone is weak evidence; explicit location cues receive higher weight. Conflicting explicit locality labels are demoted or excluded, while uncertain results are marked as unconfirmed rather than assumed local. Instagram and Telegram results are limited to publicly indexed pages. Private accounts, private groups and non-indexed content are not accessible. Public handles are extracted only when explicitly present in result URLs; internal numeric IDs are not inferred. Each selected platform is queried up to five times with Basic search (up to 100 raw hits per platform before deduplication). Multi-source missions can use up to 15 Basic requests. Search ranking estimates relevance, not factual accuracy.",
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
