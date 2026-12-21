import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { hmacHex } from '../_shared/webhookSignature.ts';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const reply = (status: number, body: object = { allowed: false }) => Response.json(body, {
    status, headers: { 'Cache-Control': 'private, no-store' },
});

// User JWT + RLS only. Never accept upstream identifiers, an owner or a
// telephone number from the caller. No service-role access here.
export async function handleContact(
    req: Request, secret: string | undefined, origin: string | undefined,
    scoped: (authorization: string) => SupabaseClient, send: typeof fetch = fetch,
): Promise<Response> {
    if (req.method !== 'POST') return reply(405);
    const authorization = req.headers.get('Authorization');
    if (!authorization?.startsWith('Bearer ')) return reply(401);
    if (!secret || !origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) return reply(503);
    try {
        const { leadId, channel } = await req.json();
        if (typeof leadId !== 'string' || !uuid.test(leadId) || !['call', 'whatsapp'].includes(channel)) return reply(400);
        const client = scoped(authorization);
        const { data: { user }, error } = await client.auth.getUser(authorization.slice(7));
        if (!user || error) return reply(401);
        const read = () => client.from('leads')
            .select('id,source_name,external_id,assigned_to,phone,mktr_dnc,do_not_contact_scope,updated_at')
            .eq('id', leadId).eq('assigned_to', user.id).eq('source_name', 'mktr').single();
        const { data: row, error: denied } = await read();
        const flags = row?.mktr_dnc;
        const id = row?.external_id;
        const owner = user.id;
        const revision = flags?.revision;
        if (denied || !row || row.id !== leadId || row.assigned_to !== owner || row.source_name !== 'mktr' ||
            !uuid.test(id) || !uuid.test(owner) || !row.updated_at || !/^[1-9][0-9]{7,14}$/.test(row.phone) ||
            row.do_not_contact_scope === 'all' || typeof revision !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(revision) ||
            !['clear', 'registered', 'skipped', 'not_requested'].includes(flags.status) ||
            (flags.validUntil !== null && !(Date.parse(flags.validUntil) > Date.now())) ||
            (channel === 'call' ? flags.noVoiceCall : flags.noTextMessage) !== false) return reply(200);
        const at = Date.now();
        const proof = await hmacHex(secret, 'mktr-contact-v1/phone\n' +
            JSON.stringify([id, owner, revision, channel, at, row.phone]));
        const body = JSON.stringify({ id, owner, revision, channel, at, proof });
        const response = await send(origin + '/api/integrations/lyfe/contact-permission', {
            method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3500),
            headers: { 'Content-Type': 'application/json',
                'X-Webhook-Signature': await hmacHex(secret, 'mktr-contact-v1/request\n' + body) },
            body,
        });
        if (!response.ok || (await response.json()).allowed !== true) return reply(200);
        // A removal or new suppression during the round trip also wins.
        const current = await read();
        if (current.error || !current.data || current.data.updated_at !== row.updated_at ||
            current.data.assigned_to !== owner || current.data.phone !== row.phone ||
            current.data.do_not_contact_scope === 'all' || current.data.mktr_dnc?.revision !== revision ||
            (flags.validUntil !== null && !(Date.parse(flags.validUntil) > Date.now())) ||
            Date.now() - at > 5000) return reply(200);
        return reply(200, { allowed: true, version: row.updated_at, owner, revision, channel });
    } catch {
        return reply(503);
    }
}
