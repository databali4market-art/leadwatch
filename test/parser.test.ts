import { describe, it, expect } from 'vitest';
import { parseForm } from '../src/domain/parsing.js';

describe('parseForm', () => {
  it('český formulář', () => {
    const c = parseForm('Jméno: Jan Novák\nE-mail: Jan@Example.com\nTelefon: +420 777 111 222\nZpráva: Ahoj');
    expect(c).toMatchObject({ name: 'Jan Novák', email: 'jan@example.com', phone: '+420 777 111 222', status: 'ok', message: 'Ahoj' });
  });
  it('záloha na Reply-To', () => expect(parseForm('Jméno: Eva', 'Eva <eva@x.cz>').email).toBe('eva@x.cz'));
  it('nerozpoznaný formulář → failed, ale text zůstane', () => {
    const c = parseForm('Dobrý den, ozvěte se mi.');
    expect(c.status).toBe('failed');
    expect(c.message).toContain('ozvěte');
  });
});

describe('parseForm – další tvary formulářů', () => {
  it('HTML tabulka (po převodu na text), popisky s hvězdičkou a bez diakritiky', async () => {
    const { htmlToText } = await import('../src/domain/text.js');
    const html = '<html><head><style>td{color:red}</style></head><body><table><tr><td><b>Jmeno*</b></td><td>Petra Svobodov&aacute;</td></tr>'
      + '<tr><td>E-mailová adresa:</td><td>petra@example.com</td></tr><tr><td>Telefonní číslo</td><td>777&nbsp;123&nbsp;456</td></tr></table></body></html>';
    const c = parseForm(htmlToText(html));
    expect(c).toMatchObject({ email: 'petra@example.com', phone: '777 123 456', status: 'ok' });
    expect(c.name).toMatch(/^Petra Svobodov/);
  });
  it('popisek na samostatném řádku, víceřádková zpráva, patička se nepřipojí', () => {
    const c = parseForm('Jméno\nJan Novák\n\nE-mail\njan@example.com\nZpráva:\nDobrý den,\nmám zájem o vůz.\n--\nOdesláno z webu');
    expect(c).toMatchObject({ name: 'Jan Novák', email: 'jan@example.com', status: 'ok' });
    expect(c.message).toBe('Dobrý den,\nmám zájem o vůz.');
  });
  it('křestní jméno + příjmení se spojí', () => expect(parseForm('Křestní jméno: Jan\nPříjmení: Novák\nTel: 777123456').name).toBe('Jan Novák'));
  it('datum a čas se nezamění za telefon', () => {
    const c = parseForm('Jméno: Jan\nOdesláno: 2026-12-08 10:15\nDatum: 8. 12. 2026');
    expect(c.phone).toBeUndefined();
    expect(c.status).toBe('partial');
  });
});
