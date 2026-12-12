export const minute = 60_000;
export const day = 24 * 60 * minute;
const formatters = new Map();

function formatter(zone) {
  if (!formatters.has(zone)) {
    if (formatters.size >= 128) formatters.clear();
    formatters.set(zone, new Intl.DateTimeFormat("en-CA", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }));
  }
  return formatters.get(zone);
}

// Fixed offsets are stored canonically so they never depend on the host's time zone.
export function fixedOffset(zone) {
  if (typeof zone !== "string") return;
  const match = /^(?:UTC)?([+-])(\d{1,2})(?::([0-5]\d))?$/i.exec(zone.trim());
  if (!match) return;
  const hours = Number(match[2]), minutes = Number(match[3] ?? 0);
  if (hours > 14 || (hours === 14 && minutes !== 0)) return;
  return (match[1] === "-" ? -1 : 1) * (hours * 60 + minutes);
}

export function offsetLabel(offset) {
  const absolute = Math.abs(offset);
  return `UTC${offset < 0 ? "-" : "+"}${String(Math.floor(absolute / 60)).padStart(2, "0")}:${String(absolute % 60).padStart(2, "0")}`;
}

export function zoneLabel(zone, epoch) {
  const fixed = fixedOffset(zone);
  const offset = fixed ?? Math.round((local(epoch, zone).naive - Math.floor(epoch / minute) * minute) / minute);
  return fixed === undefined ? `${zone} (${offsetLabel(offset)})` : offsetLabel(offset);
}

export function validZone(zone) {
  const offset = fixedOffset(zone);
  if (offset !== undefined) return offsetLabel(offset);
  if (typeof zone !== "string" || !/^(?:UTC|[A-Za-z_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(zone)) return;
  try { return formatter(zone).resolvedOptions().timeZone; } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

export function local(epoch, zone) {
  const offset = fixedOffset(zone);
  const values = Object.fromEntries(formatter(offset === undefined ? zone : "UTC").formatToParts(offset === undefined ? epoch : epoch + offset * minute).map(({ type, value }) => [type, value]));
  const date = values.year + "-" + values.month + "-" + values.day;
  const clock = Number(values.hour) * 60 + Number(values.minute);
  const start = Date.parse(date + "T00:00:00Z");
  return { date, clock, weekday: new Date(start).getUTCDay() || 7, naive: start + clock * minute };
}

export function addDays(date, count) {
  return new Date(Date.parse(date + "T00:00:00Z") + count * day).toISOString().slice(0, 10);
}

export function instant(date, clock, zone) {
  const start = Date.parse(date + "T00:00:00Z") + clock * minute;
  const fixed = fixedOffset(zone);
  if (fixed !== undefined) return start - fixed * minute;
  const offsets = [...new Set([-day, 0, day].map((delta) => local(start + delta, zone).naive - start - delta))];
  // At a repeated wall time choose the earlier instant; advance past a missing time.
  for (let wall = start; wall <= start + day; wall += minute) {
    const candidates = offsets.map((offset) => wall - offset).filter((epoch) => local(epoch, zone).naive === wall);
    if (candidates.length) return Math.min(...candidates);
  }
  throw new Error("Не удалось преобразовать время тренировки");
}

export const showTime = (clock) => String(Math.floor(clock / 60) % 24).padStart(2, "0") + ":" + String(clock % 60).padStart(2, "0");
export const showDate = (epoch, zone) => {
  const offset = fixedOffset(zone);
  return new Intl.DateTimeFormat("ru-RU", { timeZone: offset === undefined ? zone : "UTC", dateStyle: "medium", timeStyle: "short" }).format(offset === undefined ? epoch : epoch + offset * minute);
};
export function parseTime(text) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text ?? "");
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

// Round up without crossing the display category selected by the actual remainder.
export function showRemaining(ms) {
  if (ms <= 0) return '0 мин';
  const minutes = Math.ceil(ms / minute);
  if (ms < 60 * minute) return `${minutes} мин`;
  if (ms < day) return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
  return `${Math.floor(minutes / 1440)} дн ${Math.floor(minutes % 1440 / 60)} ч ${minutes % 60} мин`;
}
