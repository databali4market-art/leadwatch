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
