import { describe, it, expect } from 'vitest';
import { addBusinessMinutes, czHolidays, type SlaHours } from '../src/domain/sla.js';

const H: SlaHours = { tz: 'Europe/Prague', openMin: 480, closeMin: 1020, workdays: [1, 2, 3, 4, 5] };
const at = (iso: string, m: number, c = H) => addBusinessMinutes(new Date(iso), m, c).toISOString();

describe('SLA', () => {
  it('v pracovní době jen přičte minuty', () => expect(at('2026-06-09T07:00:00Z', 30)).toBe('2026-06-09T07:30:00.000Z'));
  it('480 min od 9:00 = 17:00 téhož dne (příklad ze zadání)', () => expect(at('2026-06-09T07:00:00Z', 480)).toBe('2026-06-09T15:00:00.000Z'));
  it('po zavření přeskočí na další ráno 8:00', () => expect(at('2026-06-09T14:50:00Z', 30)).toBe('2026-06-10T06:20:00.000Z'));
  it('víkend přeskočí na pondělí', () => expect(at('2026-06-12T14:30:00Z', 60)).toBe('2026-06-15T06:30:00.000Z'));
  it('před otevřením čeká na 8:00', () => expect(at('2026-06-09T03:00:00Z', 15)).toBe('2026-06-09T06:15:00.000Z'));
  it('vánoční svátky se přeskočí', () => expect(at('2026-12-23T15:30:00Z', 60)).toBe('2026-12-28T07:30:00.000Z'));
  it('Velký pátek a Velikonoční pondělí 2026 jsou svátky', () => {
    const h = czHolidays(2026);
    expect(h.has('2026-04-03')).toBe(true);
    expect(h.has('2026-04-06')).toBe(true);
  });
  it('přechod na letní čas (29. 3. 2026) drží 8:00 místního času', () =>
    expect(at('2026-03-27T15:30:00Z', 60)).toBe('2026-03-30T06:30:00.000Z'));
  it('24/7 nepřeskakuje nic', () => expect(at('2026-06-13T10:00:00Z', 90, { ...H, always: true })).toBe('2026-06-13T11:30:00.000Z'));
});
