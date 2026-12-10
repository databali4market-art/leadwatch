/** Výpočet lhůt v pracovní době s českými svátky. */
export interface SlaHours {
  tz: string;
  openMin: number;   // minuty od půlnoci, např. 480 = 8:00
  closeMin: number;  // 1020 = 17:00
  workdays: number[]; // 1 = pondělí … 7 = neděle (Date.getUTCDay: 0 = neděle)
  always?: boolean;  // 24/7
}

export function easterSunday(y: number): [number, number] {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}

const key = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

export function czHolidays(y: number): Set<string> {
  const s = new Set<string>();
  for (const [m, d] of [[1, 1], [5, 1], [5, 8], [7, 5], [7, 6], [9, 28], [10, 28], [11, 17], [12, 24], [12, 25], [12, 26]]) s.add(key(y, m, d));
  const [em, ed] = easterSunday(y);
  for (const off of [-2, 1]) { // Velký pátek, Velikonoční pondělí
    const t = new Date(Date.UTC(y, em - 1, ed + off));
    s.add(key(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()));
  }
  return s;
}

function localParts(d: Date, tz: string) {
  const f = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(d)) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, m: p.month, d: p.day, min: p.hour * 60 + p.minute };
}

/** Místní datum a minuta dne → okamžik (UTC). */
export function zonedToUtc(y: number, m: number, d: number, min: number, tz: string): Date {
  const target = Date.UTC(y, m - 1, d, 0, min);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = localParts(new Date(guess), tz);
    guess += target - Date.UTC(p.y, p.m - 1, p.d, 0, p.min);
  }
  return new Date(guess);
}

function isWorkday(y: number, m: number, d: number, cfg: SlaHours) {
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay() || 7;
  return cfg.workdays.includes(dow) && !czHolidays(y).has(key(y, m, d));
}

/** Přičte pracovní minuty k okamžiku `start`. */
export function addBusinessMinutes(start: Date, minutes: number, cfg: SlaHours): Date {
  if (cfg.always) return new Date(start.getTime() + minutes * 60_000);
  let cursor = start;
  let remaining = minutes;
  for (let guard = 0; guard < 800; guard++) {
    const p = localParts(cursor, cfg.tz);
    const nextDay = () => {
      const t = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
      return zonedToUtc(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), cfg.openMin, cfg.tz);
    };
    if (!isWorkday(p.y, p.m, p.d, cfg) || p.min >= cfg.closeMin) { cursor = nextDay(); continue; }
    if (p.min < cfg.openMin) { cursor = zonedToUtc(p.y, p.m, p.d, cfg.openMin, cfg.tz); continue; }
    const avail = cfg.closeMin - p.min;
    if (remaining <= avail) return new Date(cursor.getTime() + remaining * 60_000);
    remaining -= avail;
    cursor = nextDay();
  }
  throw new Error('addBusinessMinutes: nekonečná smyčka');
}
