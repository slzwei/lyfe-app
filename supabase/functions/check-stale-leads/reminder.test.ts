import { reminderBody } from './reminder.ts';

Deno.test('withdrawn imports have no reminder, active imports withhold the name and ordinary reminders keep it', () => {
    const lead = { source_name: 'mktr', full_name: 'Personal detail', assigned_to: 'owner' };
    if (reminderBody({ ...lead, assigned_to: null }, 14) !== null) throw Error('withdrawn');
    if (reminderBody(lead, 14) !== 'An MKTR lead has had no activity for 14 days') throw Error('imported');
    if (reminderBody({ ...lead, source_name: null }, 14) !== 'Personal detail has had no activity for 14 days') {
        throw Error('ordinary');
    }
});
