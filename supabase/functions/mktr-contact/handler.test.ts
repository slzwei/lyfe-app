import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { handleContact } from './handler.ts';

const id = '00000000-0000-4000-8000-000000000001';
const user = '00000000-0000-4000-8000-000000000002';
const flags = { status: 'not_requested', revision: '0', noVoiceCall: false, noTextMessage: false,
    noFax: false, validUntil: null };
const lead = { id, phone: '6591234567', source_name: 'mktr', assigned_to: user,
    updated_at: '2026-12-01', external_id: '00000000-0000-4000-8000-000000000003', mktr_dnc: flags };

async function tap(row: object | null, next = row, online = true, signedIn = true) {
    let requests = 0;
    let reads = 0;
    const scoped = () => ({
        auth: { getUser: () => ({ data: { user: signedIn ? { id: user } : null } }) },
        from() { return this; }, select() { return this; }, eq() { return this; },
        single() { return { data: reads++ === 0 ? row : next }; },
    }) as unknown as SupabaseClient;
    const transport = (async (_url: string, options: RequestInit) => {
        requests++;
        if (!online) throw new Error('Offline');
        if (String(options.body).includes(lead.phone)) throw new Error('Unexpected contact data');
        return Response.json({ allowed: true });
    }) as typeof fetch;
    const res = await handleContact(new Request('https://offline.invalid/', {
        method: 'POST', headers: { Authorization: 'Bearer synthetic' },
        body: JSON.stringify({ leadId: id, channel: 'call', owner: 'ignored' }),
    }), 'test-webhook-secret', 'https://offline.invalid', scoped, transport);
    assertEquals(res.headers.get('Cache-Control'), 'private, no-store');
    const output = await res.json();
    assertEquals('phone' in output, false);
    return [res.status, output.allowed, requests];
}

Deno.test('requires the active owner and signed revision, historical null is not clearance', async () => {
    assertEquals(await tap(lead), [200, true, 1]);
    assertEquals(await tap(lead, lead, true, false), [401, false, 0]);
    for (const row of [null, { ...lead, assigned_to: id }, { ...lead, mktr_dnc: null },
        { ...lead, mktr_dnc: { ...flags, revision: undefined } },
        { ...lead, mktr_dnc: { ...flags, noVoiceCall: true } },
        { ...lead, mktr_dnc: { ...flags, validUntil: '2001-01-01' } },
        { ...lead, do_not_contact_scope: 'all' }]) {
        assertEquals(await tap(row), [200, false, 0]);
    }
});

Deno.test('rechecks access after the upstream request and fails closed on an outage', async () => {
    assertEquals(await tap(lead, lead, false), [503, false, 1]);
    for (const changed of [null, { ...lead, assigned_to: id }, { ...lead, updated_at: '2026-12-02' },
        { ...lead, do_not_contact_scope: 'all' }, { ...lead, phone: '6591234568' }]) {
        assertEquals(await tap(lead, changed), [200, false, 1]);
    }
});
