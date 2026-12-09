import type { MailMessage, MailProvider, MailboxRef } from './types.js';

/** Simulovaná pošta (vývoj, testy, demo). Kurzor = počet už přečtených zpráv. */
export class FakeProvider implements MailProvider {
  private boxes = new Map<string, MailMessage[]>();
  failing = false;
  push(address: string, m: MailMessage) {
    const l = this.boxes.get(address) ?? [];
    l.push(m);
    this.boxes.set(address, l);
  }
  async fetchChanges(mb: MailboxRef) {
    if (this.failing) throw new Error('provider unavailable (simulovaný výpadek)');
    const all = this.boxes.get(mb.address) ?? [];
    const from = Number(mb.cursor ?? 0);
    return { messages: all.slice(from), nextCursor: String(all.length) };
  }
}
