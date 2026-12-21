import { verifyMktrContact } from '@/lib/leads/verifyMktrContact';
import type { ContactLead } from '@/lib/leads/contactPolicy';
import { supabase } from '@/lib/supabase';

jest.mock('@/lib/supabase', () => ({ supabase: { functions: { invoke: jest.fn() } } }));
const invoke = supabase.functions.invoke as jest.Mock;
const lead = { id: 'local', assigned_to: 'owner', source_name: 'mktr', phone: '6591234567',
    updated_at: 'v1', mktr_dnc: { revision: '4' } } as ContactLead;
const ok = { allowed: true, owner: 'owner', revision: '4', version: 'v1', channel: 'call' };

it('sends only the local ID and channel, and requires a fresh matching affirmative reply', async () => {
    invoke.mockResolvedValueOnce({ data: ok });
    await expect(verifyMktrContact(lead, 'call')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('mktr-contact', { body: { leadId: lead.id, channel: 'call' } });
    for (const change of [{ owner: 'other' }, { revision: '5' }, { version: 'v2' }, { channel: 'whatsapp' },
        { allowed: false }, { allowed: 'true' }]) {
        invoke.mockResolvedValueOnce({ data: { ...ok, ...change } });
        await expect(verifyMktrContact(lead, 'call')).resolves.toBe(false);
    }
    invoke.mockResolvedValueOnce({ data: ok, error: new Error('offline') });
    await expect(verifyMktrContact(lead, 'call')).resolves.toBe(false);
});
