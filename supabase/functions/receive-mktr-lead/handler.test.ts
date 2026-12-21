import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { hmacHex } from '../_shared/webhookSignature.ts';
import { handleMktrLead } from './handler.ts';

// In-memory fixture shared with the signature tests. No environment credentials.
const fixture = 'test-webhook-secret';
const id = '00000000-0000-4000-8000-000000000001';
async function send(event: string, data: object, error: { code: string } | null = null, valid = true) {
    const calls: unknown[][] = [];
    const body = JSON.stringify({ event, deliveryId: 'test-1', data });
    const timestamp = new Date().toISOString();
    const signature = await hmacHex(fixture, `${timestamp}.${body}`);
    const req = new Request('https://offline.invalid/', {
        method: 'POST',
        headers: {
            'X-Webhook-Timestamp': timestamp,
            'X-Webhook-Signature-Version': 'v2',
            'X-Webhook-Signature': 'sha256=' + (valid ? signature : ''),
        },
        body,
    });
    const response = await handleMktrLead(req, fixture, () =>
        ({
            rpc: (name: string, args: Record<string, unknown>) => {
                calls.push([name, args]);
                return Promise.resolve({ data: { success: true }, error });
            },
        }) as unknown as SupabaseClient
    );
    return { status: response.status, calls };
}

const withdrawal = { lead: { externalId: 'test' }, previousAgentId: id, assignmentRevision: '4' };

Deno.test('a signed identifier-only removal carries its previous owner and version into one RPC', async () => {
    const { status, calls } = await send('lead.unassigned', withdrawal);
    assertEquals(status, 200);
    assertEquals(calls, [['receive_mktr_ownership', {
        p_external_id: 'test', p_delivery_id: 'test-1', p_revision: '4', p_event: 'lead.unassigned',
        p_agent_id: id, p_fields: null,
    }]]);
});

Deno.test('recipient identity cannot be replaced by a conflicting routing phone', async () => {
    for (const event of ['lead.created', 'lead.assigned']) {
        const { status, calls } = await send(event, {
            lead: { externalId: 'test', firstName: 'Fixture' },
            routing: { agentExternalId: id, agentPhone: '80000000' },
            assignmentRevision: '9007199254740995',
        });
        assertEquals(status, 200);
        const args = calls[0][1] as Record<string, unknown>;
        assertEquals(args.p_agent_id, id);
        assertEquals(args.p_revision, '9007199254740995');
        assertEquals(calls.length, 1);
    }
});

Deno.test('invalid signature, identity or revision never invokes the receiver RPC', async () => {
    assertEquals(await send('lead.unassigned', withdrawal, null, false), { status: 401, calls: [] });
    for (const change of [{ previousAgentId: null }, { assignmentRevision: 0 }, { assignmentRevision: '-1' }]) {
        assertEquals(await send('lead.unassigned', { ...withdrawal, ...change }), { status: 400, calls: [] });
    }
});

Deno.test('stale ownership and database failures do not acknowledge delivery', async () => {
    assertEquals((await send('lead.unassigned', withdrawal, { code: 'P0001' })).status, 409);
    assertEquals((await send('lead.unassigned', withdrawal, { code: '23502' })).status, 500);
});

Deno.test('suppression and resubscription still use their own RPCs', async () => {
    for (const action of ['suppression', 'unsuppression']) {
        const result = await send(action === 'suppression' ? 'lead.suppressed' : 'lead.unsuppressed', {
            lead: { externalId: 'test' },
            [action]: { scope: 'marketing', reason: 'unsubscribe', occurredAt: new Date().toISOString() },
        });
        assertEquals(result.status, 200);
        assertEquals(result.calls[0][0], 'apply_mktr_lead_' + action);
    }
});

Deno.test('registry restrictions survive delivery and incomplete checks fail closed', async () => {
    const base = { lead: { externalId: 'synthetic' }, routing: { agentExternalId: id }, assignmentRevision: '1' };
    const dnc = { status: 'registered', noVoiceCall: false, noTextMessage: true, noFax: false, validUntil: null };
    for (const event of ['lead.created', 'lead.assigned']) {
        const submit = (flags: object) => send(event, { ...base, lead: { ...base.lead, dnc: flags } });
        const delivered = await submit(dnc);
        assertEquals(delivered.status, 200);
        const args = delivered.calls[0][1] as { p_fields: { dnc: object } };
        assertEquals(args.p_fields.dnc, { ...dnc, revision: '1' });
        for (const flags of [{}, { ...dnc, status: 'pending' }, { ...dnc, validUntil: '2000-01-01' }]) {
            const blocked = await submit(flags);
            assertEquals(blocked.status, 409);
            assertEquals(blocked.calls.length, 0);
        }
    }
});
