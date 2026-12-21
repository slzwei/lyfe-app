import type { Lead } from '@/types/lead';

// Null on historical imports with unknown evidence. Keep suppression independent:
// lifting marketing suppression must never lift a registry channel restriction.
type Registry = {
    revision: string;
    status: 'clear' | 'registered' | 'skipped' | 'not_requested';
    noVoiceCall: boolean;
    noTextMessage: boolean;
    noFax: boolean;
    validUntil: string | null;
};

export type ContactLead = Lead & { mktr_dnc?: Registry | null };

export function contactPolicy(lead: ContactLead, now = Date.now()) {
    const imported = lead.source_name === 'mktr';
    const flags = imported ? lead.mktr_dnc : null;
    const unavailable = imported && (!lead.assigned_to || flags == null || typeof flags.revision !== 'string' ||
        !['clear', 'registered', 'skipped', 'not_requested'].includes(flags.status) ||
        typeof flags.noVoiceCall !== 'boolean' || typeof flags.noTextMessage !== 'boolean' ||
        typeof flags.noFax !== 'boolean' || (flags.validUntil !== null && !(Date.parse(flags.validUntil) > now))
    );
    const blocked = unavailable || lead.do_not_contact_scope === 'all';
    const limitations = [
        flags?.noVoiceCall && 'No calls',
        flags?.noTextMessage && 'No texts or WhatsApp',
        flags?.noFax && 'No fax',
    ].filter(Boolean);
    return {
        call: Boolean(lead.phone) && !blocked && !flags?.noVoiceCall,
        whatsapp: Boolean(lead.phone) && !blocked && !flags?.noTextMessage,
        notice: unavailable ? 'Check contact permission before calling or messaging.' : limitations.join(' · '),
    };
}
