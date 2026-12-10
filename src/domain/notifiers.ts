import nodemailer from 'nodemailer';
import type { Notifier } from './notifier.js';
import type { GraphAuth } from '../providers/graph.js';

/** Do logu (výchozí, když není nakonfigurováno odesílání). */
export class ConsoleNotifier implements Notifier {
  async send(to: { email: string }, subject: string) { console.log(`[notifikace] → ${to.email}: ${subject}`); }
}

/** Odesílání přes Graph `sendMail` ze servisní schránky (oprávnění Mail.Send). */
export class GraphNotifier implements Notifier {
  constructor(private auth: GraphAuth, private from: string, private f: typeof fetch = fetch) {}
  async send(to: { email: string }, subject: string, body: string) {
    const r = await this.f(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(this.from)}/sendMail`, {
      method: 'POST', headers: { authorization: `Bearer ${await this.auth.token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: { subject, body: { contentType: 'Text', content: body }, toRecipients: [{ emailAddress: { address: to.email } }] }, saveToSentItems: false }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`Graph sendMail ${r.status}`);
  }
}

/** Odesílání přes SMTP (např. Gmail s heslem aplikace: smtps://uživatel:heslo@smtp.gmail.com). */
export class SmtpNotifier implements Notifier {
  private t;
  constructor(url: string, private from: string) { this.t = nodemailer.createTransport(url); }
  async send(to: { email: string }, subject: string, body: string) {
    await this.t.sendMail({ from: this.from, to: to.email, subject, text: body });
  }
}
