export interface Contact {
  name?: string; email?: string; phone?: string; message?: string;
  fields: Record<string, string>;
  status: 'ok' | 'partial' | 'failed';
}

const LABELS: Record<string, string[]> = {
  name: ['jméno', 'jmeno', 'jméno a příjmení', 'name', 'full name'],
  email: ['e-mail', 'email', 'e-mailová adresa'],
  phone: ['telefon', 'tel', 'mobil', 'phone'],
  message: ['zpráva', 'zprava', 'poznámka', 'dotaz', 'message'],
};
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RE = /(\+?\d[\d ()-]{7,}\d)/;

export function parseForm(body: string, replyTo?: string): Contact {
  const fields: Record<string, string> = {};
  for (const line of body.split(/\r?\n/)) {
    const m = line.match(/^\s*([^:]{1,40}):\s*(.+?)\s*$/);
    if (m) fields[m[1].trim()] = m[2];
  }
  const pick = (k: string) => {
    for (const [label, val] of Object.entries(fields)) if (LABELS[k].includes(label.toLowerCase())) return val;
  };
  let email = pick('email')?.match(EMAIL_RE)?.[0];
  const name = pick('name');
  let phone = pick('phone')?.match(PHONE_RE)?.[0];
  const message = pick('message');
  // záloha: Reply-To (odesílatel formulářového e-mailu je web, ne zákazník)
  if (!email && replyTo) email = replyTo.match(EMAIL_RE)?.[0];
  if (!phone) phone = body.match(PHONE_RE)?.[0]?.trim();
  const got = [name, email, phone].filter(Boolean).length;
  const status = got === 0 ? 'failed' : name && (email || phone) ? 'ok' : 'partial';
  return { name, email: email?.toLowerCase(), phone, message: message ?? body.slice(0, 2000), fields, status };
}
