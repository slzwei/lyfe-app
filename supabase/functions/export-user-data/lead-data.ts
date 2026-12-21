import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

type Row = Record<string, unknown>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function notificationLinks(row: Row): string[] {
    const data = row.data && typeof row.data === 'object' ? row.data as Row : {};
    const route = typeof data.route === 'string' ? data.route.match(/\/leads\/([^/?#]+)/)?.[1] : undefined;
    return [data.leadId, data.lead_id, route]
        .filter((id) => id != null)
        .map((id) => typeof id === 'string' ? id.toLowerCase() : '');
}

// Use the authenticated caller's client throughout. An importer stores the
// original agent in created_by even after another agent receives the lead.
export async function readLeadExport(client: SupabaseClient, uid: string, since: string) {
    const [assigned, created, activity, notifications] = await Promise.all([
        client.from('leads').select('*').eq('assigned_to', uid),
        client.from('leads').select('*').eq('created_by', uid),
        client.from('lead_activities').select('*').eq('user_id', uid),
        client.from('notifications').select('*').eq('user_id', uid).gte('created_at', since),
    ]);
    if (!assigned.data || !created.data || !activity.data || !notifications.data ||
        assigned.error || created.error || activity.error || notifications.error) {
        throw new Error('Could not verify export access');
    }

    // A transfer can occur between reads. Recheck related records in batches
    // before bundling them, including historical notifications with lead names.
    const ids = new Set<string>([
        ...assigned.data.map((r) => r.id), ...created.data.map((r) => r.id),
        ...activity.data.map((r) => r.lead_id), ...notifications.data.flatMap(notificationLinks),
    ].filter((id) => typeof id === 'string' && uuid.test(id)));
    const visible = new Map<string, Row>();
    const list = [...ids];
    for (let start = 0; start < list.length; start += 80) {
        const { data, error } = await client.from('leads').select('id,source_name,assigned_to,updated_at')
            .in('id', list.slice(start, start + 80));
        if (error || !data) throw new Error('Could not recheck export access');
        for (const lead of data) {
            if (lead.source_name !== 'mktr' || lead.assigned_to === uid) visible.set(lead.id, lead);
        }
    }
    function current(row: Row) {
        const fresh = typeof row.id === 'string' ? visible.get(row.id) : undefined;
        return fresh && fresh.source_name === row.source_name && fresh.assigned_to === row.assigned_to &&
            fresh.updated_at === row.updated_at;
    }
    return {
        leads_assigned: assigned.data.filter(current),
        leads_created: created.data.filter(current),
        lead_activities: activity.data.filter((r) => visible.has(r.lead_id)),
        notifications_last_90_days: notifications.data.filter((r) =>
            notificationLinks(r).every((id) => visible.has(id))),
    };
}
