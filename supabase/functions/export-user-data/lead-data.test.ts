import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { readLeadExport } from './lead-data.ts';

const uid = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const id = (i: number) => '10000000-0000-4000-8000-' + String(i).padStart(12, '0');
const lead = (i: number, owner: string | null = uid, source: string | null = 'mktr') =>
    ({ id: id(i), source_name: source, assigned_to: owner, created_by: uid, updated_at: '2026-01-01' });
const since = '2026-01-01T00:00:00.000Z';

function check(ok: boolean) {
    if (!ok) throw new Error('Unexpected export scope');
}

function fixture(rows: ReturnType<typeof lead>[], visible: ReturnType<typeof lead>[], fail = '') {
    let batches = 0;
    const client = createClient('https://example.invalid', 'synthetic', {
        auth: { persistSession: false, autoRefreshToken: false },
        global: {
            headers: { Authorization: 'Bearer test-user' },
            fetch: (input, init) => {
                const url = new URL(String(input));
                const table = url.pathname.split('/').pop();
                const params = url.searchParams;
                check(new Headers(init?.headers).get('Authorization') === 'Bearer test-user');
                const reply = (items: unknown[]) => Promise.resolve(Response.json(items));
                const error = () => Promise.resolve(Response.json({ message: 'Unavailable' }, { status: 403 }));
                if (table === fail) return error();
                if (table === 'leads') {
                    if (params.has('id')) {
                        if (fail === 'recheck') return error();
                        const ids = params.get('id')!.slice(4, -1).split(',');
                        check(ids.length <= 80);
                        batches++;
                        return reply(visible.filter((r) => ids.includes(r.id)));
                    }
                    if (params.get('assigned_to') === 'eq.' + uid) return reply(rows.filter(r => r.assigned_to === uid));
                    check(params.get('created_by') === 'eq.' + uid);
                    return reply(rows);
                }
                check(params.get('user_id') === 'eq.' + uid);
                if (table === 'lead_activities') return reply(rows.map(r => ({ lead_id: r.id })));
                check(table === 'notifications' && params.get('created_at') === 'gte.' + since);
                return reply([
                    { data: { unrelated: true } },
                    ...rows.map(r => ({ data: { leadId: r.id } })),
                    { data: { route: '/(tabs)/leads/' + id(2) } },
                    { data: { lead_id: id(2) } },
                    { data: { leadId: true } },
                    { data: { leadId: 'unparseable' } },
                    { data: { leadId: id(1), route: '/(tabs)/leads/' + id(2) } },
                ]);
            },
        },
    });
    return { run: () => readLeadExport(client, uid, since), batches: () => batches };
}

Deno.test('creator history never exports a transferred, withdrawn or inaccessible import', async () => {
    const rows = [lead(1), lead(2, other), lead(3, null), lead(4), lead(5, other, null)];
    const result = await fixture(rows, rows.filter(r => r.id !== id(4))).run();
    check(result.leads_assigned.map(r => r.id).join() === id(1));
    check(result.leads_created.map(r => r.id).join() === [id(1), id(5)].join());
    check(result.lead_activities.map(r => r.lead_id).join() === [id(1), id(5)].join());
    check(result.notifications_last_90_days.length === 3);
    for (const n of [2, 3, 4]) check(!JSON.stringify(result).includes(id(n)));
});

Deno.test('transfer or lost visibility during export hides linked data, including route-only notifications', async () => {
    const result = await fixture([lead(2), lead(3)], [lead(2, other)]).run();
    check(result.leads_assigned.length === 0 && result.leads_created.length === 0 && result.lead_activities.length === 0);
    check(result.notifications_last_90_days.length === 1);
});

Deno.test('scope lookup errors stop the export', async () => {
    for (const fail of ['leads', 'lead_activities', 'notifications', 'recheck']) {
        let refused = false;
        try { await fixture([lead(1)], [lead(1)], fail).run(); } catch { refused = true; }
        check(refused);
    }
});

Deno.test('revalidation uses bounded batches and drops changed lead snapshots', async () => {
    const rows = Array.from({ length: 161 }, (_, i) => lead(i + 1));
    const f = fixture(rows, [{ ...rows[0], updated_at: '2026-01-02' }, ...rows.slice(1)]);
    const result = await f.run();
    check(f.batches() === 3 && result.leads_assigned.length === 160 && result.leads_created.length === 160);
});
