import type { MailProvider, MailboxRef } from './types.js';

/** Vybere poskytovatele podle sloupce mailboxes.provider ('graph' | 'gmail' | 'fake'). */
export class MultiProvider implements MailProvider {
  constructor(private by: Record<string, MailProvider>) {}
  fetchChanges(mb: MailboxRef) {
    const p = this.by[mb.provider ?? ''];
    if (!p) return Promise.reject(new Error(`Poskytovatel „${mb.provider}" není nakonfigurován (chybí přístupové údaje v prostředí)`));
    return p.fetchChanges(mb);
  }
}
