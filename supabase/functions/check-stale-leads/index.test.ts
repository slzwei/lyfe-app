// In-memory integration test for the scheduled function. No cron job,
// external network access or live secrets are used.
type Handler = (req: Request) => Promise<Response>;

function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(message);
}

Deno.test('reminders exclude unassigned imports, count saved rows and report lookup or insert failures', async () => {
    const { serve } = Deno;
    const { get } = Deno.env;
    const originalFetch = globalThis.fetch;
    const env: Record<string, string> = {
        SUPABASE_URL: 'https://fixture.invalid',
        SUPABASE_SERVICE_ROLE_KEY: 'test-service',
        CRON_SECRET: 'test-cron',
    };
    let handle: Handler | undefined;
    const inserts: string[] = [];
    let failed = '';
    const reply = (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        check(url.origin === env.SUPABASE_URL, 'unexpected destination');
        const table = url.pathname.split('/').pop();
        const action = init.method === 'POST' ? 'insert' : table;
        const send = (data: unknown, status = 200) => Promise.resolve(Response.json(data, { status }));
        if (action === failed) return send({ message: 'unavailable' }, 403);
        if (action === 'leads') {
            check(url.searchParams.get('assigned_to') === 'not.is.null', 'expected owner filter');
            const row = { source_name: 'mktr', full_name: 'Sensitive', assigned_to: 'agent', updated_at: '2026-01-01' };
            return send([{ ...row, id: 'held' }, { ...row, id: 'normal', source_name: null, full_name: 'Ordinary' }]);
        }
        if (action === 'users') return send([{ id: 'agent', reports_to: 'manager' }]);
        if (action === 'notifications') return send([]);
        check(table === 'notifications' && action === 'insert', 'unexpected API call');
        check(url.searchParams.get('select') === 'id', 'missing write receipt');
        inserts.push(String(init.body));
        return send([{ id: 'recorded' }]);
    };
    try {
        Object.assign(Deno.env, { get: (key: string) => env[key] });
        Object.assign(Deno, { serve: (fn: Handler) => { handle = fn; } });
        Object.assign(globalThis, { fetch: reply });
        await import('./index.ts');
        check(handle, 'missing handler');
        const request = () => new Request('https://fixture.invalid/check', {
            method: 'POST', headers: { Authorization: 'Bearer test-cron' },
        });
        const noAuth = await handle(new Request('https://fixture.invalid/check', { method: 'POST' }));
        check(noAuth.status === 401, 'missing cron authentication');
        const ok = await handle(request());
        check(ok.status === 200 && (await ok.json()).sent === 1, 'wrong number of recorded reminders');
        check(inserts.length === 1 && JSON.parse(inserts[0]).length === 2, 'expected two proposed reminders');
        check(inserts[0].includes('Ordinary') && !inserts[0].includes('Sensitive'), 'unexpected name in message');
        for (failed of ['leads', 'notifications', 'users', 'insert']) {
            check((await handle(request())).status === 500, 'failed operation reported success');
        }
        check(inserts.length === 1, 'sent after failed lookup');
    } finally {
        Object.assign(globalThis, { fetch: originalFetch });
        Object.assign(Deno, { serve });
        Object.assign(Deno.env, { get });
    }
});
