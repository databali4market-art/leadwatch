import { describe, it, expect } from 'vitest';
import { setup } from './helpers.js';
import { buildApp } from '../src/server.js';

describe('API', () => {
  it('webhook → přiřazení → převzetí → audit; izolace rolí; neznámý token 404', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock, devAuth: true });
    const post = (token: string, payload: object) => app.inject({ method: 'POST', url: `/ingest/${token}`, payload });
    expect((await post('spatny', { submissionId: '1' })).statusCode).toBe(404);
    const body = { submissionId: 's1', name: 'Jan', email: 'jan@example.com', subject: 'nové vozy', message: 'Dotaz' };
    expect((await post('demo-token', body)).json().result).toBe('created');
    expect((await post('demo-token', body)).json().result).toBe('duplicate');

    const as = (u: string) => ({ 'x-user-id': u });
    const list = (await app.inject({ url: '/api/leads', headers: as('adam') })).json();
    expect(list).toHaveLength(1);
    const id = list[0].id;
    expect((await app.inject({ method: 'POST', url: `/api/leads/${id}/claim`, headers: as('eva') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/leads/${id}/assign`, headers: as('adam'), payload: { userId: 'eva' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `/api/leads/${id}/claim`, headers: as('adam') })).statusCode).toBe(200);
    const ev = (await app.inject({ url: `/api/leads/${id}/events`, headers: as('adam') })).json();
    expect(ev.map((e: any) => e.type)).toEqual(expect.arrayContaining(['created', 'claimed']));
    expect((await app.inject({ url: '/api/leads' })).statusCode).toBe(403);
    const stats = (await app.inject({ url: '/api/stats', headers: as('olga') })).json();
    expect(stats.responded).toBe(1);
  });

  it('webhook odmítne neplatný vstup', async () => {
    const s = await setup();
    const app = buildApp({ db: s.db, clock: s.clock });
    expect((await app.inject({ method: 'POST', url: '/ingest/demo-token', payload: { email: 'x' } })).statusCode).toBe(400);
  });
});
