/**
 * Scheduled edge function: check for stale leads (no activity in 14 days).
 *
 * Called by pg_cron daily at 9am SGT. Notifies the agent's manager.
 * Deduplicates by checking if a stale notification was already sent for the
 * same lead in the last 7 days.
 */
import { reminderBody } from './reminder.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const STALE_DAYS = 14;
const DEDUP_DAYS = 7;

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
    const enc = new TextEncoder();
    const aBuf = enc.encode(a);
    const bBuf = enc.encode(b);
    if (aBuf.length !== bBuf.length) return false;
    // Use a fresh random key each call — makes offline precomputation impossible
    const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const [sigA, sigB] = await Promise.all([
        crypto.subtle.sign('HMAC', key, aBuf),
        crypto.subtle.sign('HMAC', key, bBuf),
    ]);
    const viewA = new Uint8Array(sigA);
    const viewB = new Uint8Array(sigB);
    let result = 0;
    for (let i = 0; i < viewA.length; i++) result |= viewA[i] ^ viewB[i];
    return result === 0;
}

Deno.serve(async (req) => {
    if (req.method === 'OPTIONS') {
        return new Response(null, { status: 204 });
    }

    // ── Cron authentication (timing-safe) ────────────────────────
    const cronSecret = Deno.env.get('CRON_SECRET');
    if (!cronSecret) {
        console.error('[check-stale-leads] CRON_SECRET not configured');
        return new Response(JSON.stringify({ error: 'Server misconfiguration' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
        });
    }
    const authHeader = req.headers.get('Authorization');
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const authorized = token && (await timingSafeEqual(token, cronSecret));
    if (!authorized) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
        });
    }

    try {
        const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

        const staleDate = new Date(Date.now() - STALE_DAYS * 24 * 60 * 60 * 1000).toISOString();
        const dedupSince = new Date(Date.now() - DEDUP_DAYS * 24 * 60 * 60 * 1000).toISOString();

        // Find leads with no update in STALE_DAYS and not already won/lost
        const { data: staleLeads, error: staleError } = await supabase
            .from('leads')
            .select('id, full_name, assigned_to, updated_at, source_name')
            .not('assigned_to', 'is', null)
            .lt('updated_at', staleDate)
            .not('status', 'in', '("won","lost")');

        if (staleError || !staleLeads) throw new Error('Stale lead lookup failed');
        if (staleLeads.length === 0) {
            return new Response(JSON.stringify({ sent: 0 }), {
                headers: { 'Content-Type': 'application/json' },
            });
        }

        // Get recently sent stale notifications to dedup
        const { data: recentNotifs, error: recentError } = await supabase
            .from('notifications')
            .select('data')
            .eq('type', 'lead_stale')
            .gte('created_at', dedupSince);

        if (recentError || !recentNotifs) throw new Error('Reminder deduplication failed');
        const recentlyNotified = new Set(
            recentNotifs
                .map((n: { data: Record<string, unknown> }) => (n.data as Record<string, string>)?.leadId)
                .filter(Boolean),
        );

        // Filter out already-notified leads
        const newStaleLeads = staleLeads.filter((l: { id: string }) => !recentlyNotified.has(l.id));
        if (newStaleLeads.length === 0) {
            return new Response(JSON.stringify({ sent: 0 }), {
                headers: { 'Content-Type': 'application/json' },
            });
        }

        // Look up managers for each agent
        const agentIds = [...new Set(newStaleLeads.map((l: { assigned_to: string }) => l.assigned_to))];
        const { data: agents, error: agentError } = await supabase.from('users')
            .select('id, reports_to').in('id', agentIds);
        if (agentError || !agents) throw new Error('Manager lookup failed');

        const agentManagerMap = new Map<string, string>();
        for (const agent of agents) {
            if (agent.reports_to) agentManagerMap.set(agent.id, agent.reports_to);
        }

        let totalSent = 0;
        const rows: Array<{
            user_id: string;
            type: string;
            title: string;
            body: string;
            data: Record<string, unknown>;
        }> = [];

        for (const lead of newStaleLeads) {
            const managerId = agentManagerMap.get(lead.assigned_to);
            if (!managerId) continue;

            const daysSince = Math.floor((Date.now() - new Date(lead.updated_at).getTime()) / (1000 * 60 * 60 * 24));

            const body = reminderBody(lead, daysSince);
            if (!body) continue;
            rows.push({
                user_id: managerId,
                type: 'lead_stale',
                title: 'Stale Lead',
                body,
                data: {
                    route: `/(tabs)/leads/${lead.id}`,
                    leadId: lead.id,
                },
            });
        }

        if (rows.length > 0) {
            // A database guard can suppress an insert. Count only recorded reminders.
            const { data: inserted, error } = await supabase.from('notifications').insert(rows).select('id');
            if (error || !inserted) throw new Error('Reminder insert failed');
            totalSent = inserted.length;
        }

        return new Response(JSON.stringify({ sent: totalSent }), {
            headers: { 'Content-Type': 'application/json' },
        });
    } catch (err) {
        console.error('[check-stale-leads]', err);
        return new Response(JSON.stringify({ error: 'Internal server error' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
        });
    }
});
