import { supabase } from '@/lib/supabase';
import type { ContactLead } from './contactPolicy';

// The mobile copy is advisory. Only the current signed-in owner and
// the upstream, revision-bound phone can authorize a contact.
export async function verifyMktrContact(lead: ContactLead, channel: 'call' | 'whatsapp'): Promise<boolean> {
    if (lead.source_name !== 'mktr' || !lead.mktr_dnc?.revision || !lead.assigned_to) return false;
    const started = Date.now();
    const { data, error } = await supabase.functions.invoke('mktr-contact', {
        body: { leadId: lead.id, channel },
    });
    return !error && data?.allowed === true && data.channel === channel && data.owner === lead.assigned_to &&
        Boolean(lead.updated_at) && data.version === lead.updated_at && data.revision === lead.mktr_dnc?.revision &&
        Date.now() - started < 6500;
}
