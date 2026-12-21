// A reminder can outlive the assignment. Resolve the current lead in the
// authenticated app and keep imported contact details out of the message.
export function reminderBody(
    lead: { source_name: string | null; full_name: string; assigned_to: string | null },
    days: number,
): string | null {
    if (!lead.assigned_to) return null;
    const label = lead.source_name === 'mktr' ? 'An MKTR lead' : lead.full_name;
    return `${label} has had no activity for ${days} days`;
}
