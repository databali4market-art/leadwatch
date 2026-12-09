/** Hodiny předávané všude, kde záleží na čase (testy a demo je posouvají). */
export class Clock {
  private offsetMs = 0;
  now(): Date { return new Date(Date.now() + this.offsetMs); }
  advance(minutes: number) { this.offsetMs += minutes * 60_000; }
}
export class FixedClock extends Clock {
  constructor(private t: Date) { super(); }
  override now() { return new Date(this.t); }
  override advance(minutes: number) { this.t = new Date(this.t.getTime() + minutes * 60_000); }
  set(t: Date) { this.t = t; }
}
