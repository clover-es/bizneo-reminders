export type DayOffReason = "holiday" | "rest" | "absence";

export interface ParsedScheduling {
  found: boolean;
  isDayOff?: boolean;
  scheduledMinutes?: number;
  reason?: DayOffReason;
}

interface ParsedCard {
  attrs: string;
  classAttr: string;
  payloadKind?: string;
  bodyHtml: string;
  timeRangesMinutes: number;
  hasTimeRange: boolean;
  hasHoursOnly: number | undefined;
}

const DAY_OFF_CLASS_RE = /\b(?:public-holiday|is-holiday|holiday|is-striped|day-off|is-day-off|is-rest-day|is-non-working)\b/i;
const ABSENCE_CLASS_RE = /\b(?:absence|is-absence|vacation|is-vacation|leave|is-leave|time-off|is-time-off)\b/i;
const HOLIDAY_KIND_RE = /^(?:holiday|public_holiday|public-holiday)$/i;
const REST_KIND_RE = /^(?:rest|day_off|day-off|rest_day|rest-day)$/i;
const ABSENCE_KIND_RE = /^(?:absence|vacation|leave|time_off|time-off|sick_leave|sick-leave)$/i;

const HOLIDAY_TEXT_RE = /^(?:public\s+holidays?|holidays?|festivos?|d[ií]as?\s+festivos?)\b/i;
const REST_TEXT_RE = /^(?:rest\s+days?|days?\s+off|d[ií]as?\s+de\s+descanso|d[ií]as?\s+libres?)\b/i;
const ABSENCE_TEXT_RE = /^(?:vacations?|annual\s+leave|paid\s+leave|unpaid\s+leave|sick\s+leave|time\s+off|absences?|vacaciones|ausencias?|bajas?(?:\s+m[eé]dicas?)?|permisos?)\b|^leave$/i;

function decodeEntities(value: string): string {
  return value
    .replace(/&quot;/gi, "\"")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&");
}

function stripTags(value: string): string {
  return decodeEntities(value).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function extractAttr(attrs: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`\\b${escaped}=["']([^"']*)["']`, "i").exec(attrs);
  return match ? decodeEntities(match[1] ?? "") : undefined;
}

function parsePayloadKind(attrs: string): string | undefined {
  const raw = extractAttr(attrs, "data-payload");
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { kind?: unknown };
    return typeof parsed.kind === "string" ? parsed.kind : undefined;
  } catch {
    return undefined;
  }
}

function sumTimeRanges(text: string): { minutes: number; found: boolean } {
  const re = /\b(\d{1,2}):(\d{2})\s*[-–]\s*(\d{1,2}):(\d{2})\b/g;
  let total = 0;
  let found = false;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = Number(match[1]) * 60 + Number(match[2]);
    const end = Number(match[3]) * 60 + Number(match[4]);
    if (end > start) {
      total += end - start;
      found = true;
    }
  }
  return { minutes: total, found };
}

function parseHoursOnly(text: string): number | undefined {
  const match = text.match(/^\s*(\d{1,2})\s*h(?:ours?)?(?:\s*(\d{1,2})\s*m(?:in)?)?\s*$/i);
  if (!match) return undefined;
  return Number(match[1]) * 60 + Number(match[2] ?? 0);
}

function extractCards(slideHtml: string): ParsedCard[] {
  const cards: ParsedCard[] = [];
  const openCardRe = /<div\b([^>]*\bclass=["'][^"']*\bschedule-assig(?:n)?ment\b[^"']*["'][^>]*)>/gi;
  const divTokenRe = /<\/?div\b[^>]*>/gi;

  let match: RegExpExecArray | null;
  while ((match = openCardRe.exec(slideHtml)) !== null) {
    const attrs = match[1] ?? "";
    const bodyStart = match.index + match[0].length;
    divTokenRe.lastIndex = bodyStart;
    let depth = 1;
    let bodyEnd = slideHtml.length;
    let token: RegExpExecArray | null;
    while ((token = divTokenRe.exec(slideHtml)) !== null) {
      if (token[0].startsWith("</")) {
        depth -= 1;
        if (depth === 0) {
          bodyEnd = token.index;
          break;
        }
      } else if (!token[0].endsWith("/>")) {
        depth += 1;
      }
    }
    const bodyHtml = slideHtml.slice(bodyStart, bodyEnd);
    const plain = stripTags(bodyHtml);
    const ranges = sumTimeRanges(plain);
    const h3Text = [...bodyHtml.matchAll(/<span\b[^>]*class=["'][^"']*\bh3\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi)]
      .map(m => stripTags(m[1] ?? ""));
    let hoursOnly: number | undefined;
    for (const part of h3Text) {
      const parsed = parseHoursOnly(part);
      if (parsed !== undefined) {
        hoursOnly = (hoursOnly ?? 0) + parsed;
      }
    }

    cards.push({
      attrs,
      classAttr: extractAttr(attrs, "class") ?? "",
      payloadKind: parsePayloadKind(attrs),
      bodyHtml,
      timeRangesMinutes: ranges.minutes,
      hasTimeRange: ranges.found,
      hasHoursOnly: hoursOnly
    });
  }
  return cards;
}

function classifyDayOffCard(card: ParsedCard): DayOffReason | undefined {
  const dragItem = extractAttr(card.attrs, "data-timeline-drag-item");
  if (dragItem && dragItem.toLowerCase() === "day-off") return "rest";

  if (/\b(?:public-holiday|is-holiday|holiday)\b/i.test(card.classAttr)) return "holiday";
  if (/\b(?:is-striped|day-off|is-day-off|is-rest-day|is-non-working)\b/i.test(card.classAttr)) return "rest";
  if (card.payloadKind && HOLIDAY_KIND_RE.test(card.payloadKind)) return "holiday";
  if (card.payloadKind && REST_KIND_RE.test(card.payloadKind)) return "rest";

  const boldTexts = [...card.bodyHtml.matchAll(/<b\b[^>]*>([\s\S]*?)<\/b>/gi)]
    .map(m => stripTags(m[1] ?? ""))
    .filter(Boolean);
  const labelCandidates = boldTexts.length > 0 ? boldTexts : [stripTags(card.bodyHtml)];

  const isAbsenceClass = ABSENCE_CLASS_RE.test(card.classAttr);
  const isAbsenceKind = Boolean(card.payloadKind && ABSENCE_KIND_RE.test(card.payloadKind));
  if (isAbsenceClass || isAbsenceKind) {
    if (!card.hasTimeRange) return "absence";
    return undefined;
  }

  for (const label of labelCandidates) {
    if (HOLIDAY_TEXT_RE.test(label) && !card.hasTimeRange) return "holiday";
    if (REST_TEXT_RE.test(label) && !card.hasTimeRange) return "rest";
    if (ABSENCE_TEXT_RE.test(label) && !card.hasTimeRange) return "absence";
  }

  if (DAY_OFF_CLASS_RE.test(card.classAttr)) return "rest";
  return undefined;
}

function findSlideForDate(html: string, dateStr: string): string | undefined {
  const slides = html.split(/<div\b[^>]*\bclass=["'][^"']*\bswiper-slide\b[^"']*["'][^>]*>/i).slice(1);
  if (slides.length === 0) return undefined;
  const escaped = dateStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dateLinkRe = new RegExp(`[?&]date=${escaped}(?:\\b|["'&])`, "i");
  const sourceDateRe = new RegExp(`source_date(?:&quot;|")\\s*:\\s*(?:&quot;|")${escaped}(?:&quot;|")`, "i");
  return slides.find(slide => dateLinkRe.test(slide) || sourceDateRe.test(slide));
}

export function parseScheduling(html: string, dateStr: string): ParsedScheduling {
  if (!html || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return { found: false };
  }
  const slide = findSlideForDate(html, dateStr);
  if (!slide) {
    return { found: false };
  }

  const cards = extractCards(slide);
  if (cards.length === 0) {
    if (/data-timeline-drag-item=["']day-off["']/i.test(slide)) {
      return { found: true, isDayOff: true, scheduledMinutes: 0, reason: "rest" };
    }
    return { found: true };
  }

  let dayOffReason: DayOffReason | undefined;
  let totalScheduled = 0;
  let hasScheduled = false;

  for (const card of cards) {
    const reason = classifyDayOffCard(card);
    if (reason) {
      dayOffReason = dayOffReason ?? reason;
      continue;
    }
    const isPartialAbsence = ABSENCE_CLASS_RE.test(card.classAttr)
      || Boolean(card.payloadKind && ABSENCE_KIND_RE.test(card.payloadKind));
    if (isPartialAbsence) {
      continue;
    }
    if (card.hasTimeRange) {
      totalScheduled += card.timeRangesMinutes;
      hasScheduled = true;
    } else if (card.hasHoursOnly !== undefined) {
      totalScheduled += card.hasHoursOnly;
      hasScheduled = true;
    }
  }

  if (dayOffReason) {
    return { found: true, isDayOff: true, scheduledMinutes: 0, reason: dayOffReason };
  }

  if (hasScheduled) {
    return { found: true, isDayOff: false, scheduledMinutes: totalScheduled };
  }

  return { found: true };
}
