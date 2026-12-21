import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { handleContact } from './handler.ts';

Deno.serve((req) => handleContact(req, Deno.env.get('MKTR_WEBHOOK_SECRET'), Deno.env.get('MKTR_API_ORIGIN'),
    (Authorization) => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
        global: { headers: { Authorization } },
        auth: { persistSession: false, autoRefreshToken: false },
    })
));
