// Exercise the registered entry point with the real client library. The test
// worker uses in-memory responses only and needs no network or secret access.
type Handler = (req: Request) => Promise<Response>;
const user = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const current = '10000000-0000-4000-8000-000000000001';
const old = '10000000-0000-4000-8000-000000000002';

function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(message);
}

Deno.test('export checks caller access, uploads only permitted data, and refuses to sign after a failed lookup', async () => {
    const { serve } = Deno;
    const { get } = Deno.env;
    const originalFetch = globalThis.fetch;
    const env: Record<string, string> = {
        SUPABASE_URL: 'https://fixture.invalid',
        SUPABASE_ANON_KEY: 'test-public',
        SUPABASE_SERVICE_ROLE_KEY: 'test-service',
    };
    const rows = [current, old].map((id) => ({
        id, assigned_to: user, created_by: user, source_name: 'mktr', updated_at: '2026-01-01',
    }));
    let handle: Handler | undefined;
    const uploads: string[] = [];
    const access: string[] = [];
    let signs = 0;
    let failRecheck = false;
    const reply = async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        check(url.origin === env.SUPABASE_URL, 'unexpected destination');
        const path = url.pathname;
        const auth = new Headers(init.headers).get('Authorization');
        if (path === '/auth/v1/user') {
            check(auth === 'Bearer test-user', 'session was not validated');
            return Response.json({ id: user });
        }
        if (path.startsWith('/storage/v1/object/sign/')) {
            signs++;
            return Response.json({ signedURL: '/signed/fixture' });
        }
        if (path.startsWith('/storage/v1/object/user-data-exports/' + user + '/')) {
            check(auth === 'Bearer test-service', 'upload identity');
            check(init.body instanceof FormData, 'expected form upload');
            const blob = init.body.get('');
            check(blob instanceof Blob, 'expected export');
            uploads.push(await blob.text());
            return Response.json({ Key: 'fixture' });
        }
        check(path.startsWith('/rest/v1/'), 'unexpected API');
        const table = path.slice('/rest/v1/'.length);
        if (['leads', 'lead_activities', 'notifications'].includes(table)) {
            check(auth === 'Bearer test-user', 'privileged lead access');
            access.push(table);
            if (table === 'lead_activities') return Response.json([{ lead_id: old }]);
            if (table === 'notifications') {
                return Response.json([{ data: { leadId: old, leadName: 'private fixture' } }, { data: {} }]);
            }
            if (url.searchParams.has('id')) {
                if (failRecheck) return Response.json({ message: 'unavailable' }, { status: 403 });
                return Response.json([rows[0], { ...rows[1], assigned_to: other }]);
            }
            return Response.json(rows);
        }
        return Response.json([]);
    };
    try {
        Object.assign(Deno.env, { get: (key: string) => env[key] });
        Object.assign(Deno, { serve: (fn: Handler) => { handle = fn; } });
        Object.assign(globalThis, { fetch: reply });
        await import('./index.ts');
        check(handle, 'handler was not registered');
        const request = () => new Request('https://fixture.invalid/export', {
            method: 'POST', headers: { Authorization: 'Bearer test-user' },
        });
        const noAuth = await handle(new Request('https://fixture.invalid/export', { method: 'POST' }));
        check(noAuth.status === 401 && !access.length, 'unauthenticated request reached data');
        const ok = await handle(request());
        check(ok.status === 200 && signs === 1 && uploads.length === 1, 'expected one signed export');
        check(access.length === 5 && uploads[0].includes(current), 'missing permitted data');
        check(!uploads[0].includes(old) && !uploads[0].includes('private fixture'), 'export included old data');
        failRecheck = true;
        const failed = await handle(request());
        check(failed.status === 500 && signs === 1 && uploads.length === 1, 'failed lookup must block file creation');
    } finally {
        Object.assign(globalThis, { fetch: originalFetch });
        Object.assign(Deno, { serve });
        Object.assign(Deno.env, { get });
    }
});
