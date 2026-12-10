export interface Contact {
  name?: string; email?: string; phone?: string; message?: string;
  fields: Record<string, string>;
  status: 'ok' | 'partial' | 'failed';
}

/** Popisky polí v běžných formulářích (CZ/SK/EN). Porovnává se bez diakritiky, velikosti písmen, hvězdičky a dvojtečky. */
const LABELS: Record<'name' | 'first' | 'last' | 'email' | 'phone' | 'message', string[]> = {
  name: ['jmeno', 'jmeno a prijmeni', 'cele jmeno', 'vase jmeno', 'meno', 'meno a priezvisko', 'name', 'full name', 'your name', 'kontaktni osoba', 'zakaznik'],
  first: ['krestni jmeno', 'first name', 'firstname', 'given name'],
  last: ['prijmeni', 'priezvisko', 'last name', 'lastname', 'surname', 'family name'],
  email: ['e-mail', 'email', 'e-mailova adresa', 'emailova adresa', 'vas e-mail', 'vas email', 'e-mail address', 'email address', 'your email', 'mail'],
  phone: ['telefon', 'tel', 'tel.', 'telefonni cislo', 'tel. cislo', 'mobil', 'mobilni telefon', 'telefonne cislo', 'phone', 'phone number', 'mobile', 'telephone'],
  message: ['zprava', 'text zpravy', 'vase zprava', 'poznamka', 'dotaz', 'vas dotaz', 'vzkaz', 'sprava', 'message', 'your message', 'comment', 'popis', 'pozadavek'],
};
const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[*:]+/g, '').replace(/\s+/g, ' ').trim();
const KIND = new Map<string, keyof typeof LABELS>();
for (const [k, ls] of Object.entries(LABELS)) for (const l of ls) KIND.set(l, k as keyof typeof LABELS);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_RE = /\+?\d[\d ()./-]{7,}\d/g;
const digits = (s: string) => s.replace(/\D/g, '').length;
/** Telefon: 9–15 číslic, ne datum ani čas (časté v patičkách formulářů: „Odesláno 2026-12-08 10:15"). */
function findPhone(s: string): string | undefined {
  for (const m of s.match(PHONE_RE) ?? []) {
    const c = m.trim();
    if (/\d{4}-\d{1,2}-\d{1,2}|\d{1,2}\.\s?\d{1,2}\.\s?\d{4}|\d{1,2}:\d{2}/.test(c)) continue;
    const n = digits(c);
    if (n >= 9 && n <= 15) return c;
  }
}

/**
 * Rozpozná kontakt z textu formulářového e-mailu. Podporuje „Popisek: hodnota", „Popisek<Tab>hodnota"
 * i popisek na samostatném řádku s hodnotou na dalším řádku. Víceřádková zpráva se sloučí.
 * Nerozpoznaný formulář se nikdy nezahodí (status partial / failed).
 */
export function parseForm(body: string, replyTo?: string): Contact {
  const fields: Record<string, string> = {};
  const byKind: Partial<Record<keyof typeof LABELS, string>> = {};
  const lines = body.split(/\r?\n/);
  let lastKind: keyof typeof LABELS | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let label: string | undefined, val: string | undefined;
    const m = line.match(/^\s*([^:\t]{1,40}?)\s*(?::|\t)\s*(.*?)\s*$/);
    if (m && !/^https?$/i.test(m[1])) { label = m[1]; val = m[2]; }
    else if (KIND.has(norm(line))) { label = line.trim(); val = ''; }
    if (/^\s*(-{2,}|_{2,}|={2,})\s*$/.test(line)) { lastKind = null; continue; } // oddělovač patičky
    if (label === undefined) {
      // pokračování víceřádkové zprávy
      if (lastKind === 'message' && line.trim()) byKind.message = `${byKind.message ?? ''}\n${line.trim()}`.trim();
      continue;
    }
    const kind = KIND.get(norm(label));
    if (!val && kind) { // hodnota na dalším neprázdném řádku
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && !KIND.has(norm(lines[j].split(/[:\t]/)[0]))) { val = lines[j].trim(); i = j; }
    }
    if (!val) { lastKind = kind ?? null; continue; }
    fields[label.trim().replace(/[*\s]+$/, '')] = val;
    if (kind && byKind[kind] === undefined) byKind[kind] = val;
    lastKind = kind ?? null;
  }

  let name = byKind.name ?? ([byKind.first, byKind.last].filter(Boolean).join(' ') || undefined);
  let email = byKind.email?.match(EMAIL_RE)?.[0];
  let phone = byKind.phone ? (findPhone(byKind.phone) ?? (digits(byKind.phone) >= 6 ? byKind.phone.trim() : undefined)) : undefined;
  // záloha: Reply-To (odesílatel formulářového e-mailu je web, ne zákazník), pak e-mail a telefon kdekoli v textu
  if (!email && replyTo) email = replyTo.match(EMAIL_RE)?.[0];
  if (!phone) phone = findPhone(body);
  name = name?.slice(0, 200);
  const got = [name, email, phone].filter(Boolean).length;
  const status = got === 0 ? 'failed' : name && (email || phone) ? 'ok' : 'partial';
  return { name, email: email?.toLowerCase(), phone, message: (byKind.message ?? body).slice(0, 5000), fields, status };
}
