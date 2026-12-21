import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { handleMktrLead } from './handler.ts';

Deno.serve((req) =>
    handleMktrLead(req, Deno.env.get('MKTR_WEBHOOK_SECRET'), () =>
        createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!),
    ),
);
