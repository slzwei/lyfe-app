import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
// Signature verification lives in _shared so it is reachable from a test —
// the server entrypoint registers the handler after module load.
import { verifySignature } from '../_shared/webhookSignature.ts';

// NOTE: CORS headers retained for admin dashboard compatibility. This endpoint
// primarily serves as a machine-to-machine webhook (HMAC-authenticated).
const allowedOrigin = Deno.env.get('ADMIN_ORIGIN') || 'https://admin.lyfe.app';

const corsHeaders = {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Headers':
        'authorization, x-client-info, apikey, content-type, x-webhook-event, x-webhook-delivery-id, x-webhook-signature, x-webhook-timestamp',
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
}

export async function handleMktrLead(
    req: Request,
    webhookSecret: string | undefined,
    client: () => SupabaseClient,
): Promise<Response> {
    if (req.method === 'OPTIONS') {
        return new Response('ok', { headers: corsHeaders });
    }

    try {
        // ── Signature verification ────────────────────────────────
        if (!webhookSecret) {
            console.error('[receive-mktr-lead] MKTR_WEBHOOK_SECRET not configured');
            return jsonResponse({ error: 'Server misconfiguration' }, 500);
        }

        const signatureHeader = req.headers.get('X-Webhook-Signature');
        if (!signatureHeader) {
            return jsonResponse({ error: 'Missing signature' }, 401);
        }

        // Body-size cap before req.text() — prevents memory DoS via multi-MB payloads.
        // Real MKTR payloads are <10KB; 256KB is generous.
        const MAX_BODY_BYTES = 256 * 1024;
        const declaredLen = Number(req.headers.get('Content-Length') || '0');
        if (declaredLen > MAX_BODY_BYTES) {
            return jsonResponse({ error: 'Request body too large' }, 413);
        }

        const rawBody = await req.text();
        if (rawBody.length > MAX_BODY_BYTES) {
            return jsonResponse({ error: 'Request body too large' }, 413);
        }

        // Read the timestamp BEFORE verifying — under v2 it is part of what was
        // signed, so verification cannot happen without it.
        const timestampHeader = req.headers.get('X-Webhook-Timestamp');
        const signatureVersion = req.headers.get('X-Webhook-Signature-Version');

        const valid = await verifySignature(rawBody, signatureHeader, webhookSecret, timestampHeader, signatureVersion);
        if (!valid) {
            return jsonResponse({ error: 'Invalid signature' }, 401);
        }

        // ── Replay protection (timestamp mandatory) ────────────────
        if (!timestampHeader) {
            return jsonResponse({ error: 'Missing timestamp' }, 401);
        }
        const ts = new Date(timestampHeader).getTime();
        const now = Date.now();
        if (isNaN(ts) || Math.abs(now - ts) > 5 * 60 * 1000) {
            return jsonResponse({ error: 'Timestamp too old or invalid' }, 401);
        }

        // ── Parse and validate payload ────────────────────────────
        interface MktrWebhookPayload {
            event: string;
            deliveryId: string;
            data: {
                lead: Record<string, unknown>;
                assignmentRevision?: string;
                previousAgentId?: string;
                routing?: { agentExternalId?: string; agentPhone?: string; mode?: string };
                campaign?: { name?: string };
                qrTag?: { slug?: string };
                suppression?: unknown;
                unsuppression?: unknown;
            };
        }
        let payload: MktrWebhookPayload;
        try {
            payload = JSON.parse(rawBody);
        } catch {
            return jsonResponse({ error: 'Invalid JSON' }, 400);
        }

        const { event, deliveryId, data } = payload;
        const SUPPORTED_EVENTS = [
            'lead.created',
            'lead.assigned',
            'lead.unassigned',
            'lead.suppressed',
            'lead.unsuppressed',
        ];
        if (!SUPPORTED_EVENTS.includes(event)) {
            return jsonResponse({ error: 'Unsupported event type' }, 400);
        }
        if (typeof data?.lead?.externalId !== 'string' || !data.lead.externalId.trim() || data.lead.externalId.length > 200) {
            return jsonResponse({ error: 'Missing data.lead.externalId' }, 400);
        }

        // Truncate string fields defensively — prevents an upstream bug or
        // malicious caller from inserting megabyte-long names/emails.
        const trim = (v: unknown, max: number): string | undefined => {
            if (typeof v !== 'string') return undefined;
            return v.slice(0, max);
        };
        const rawLead = data.lead;
        const lead = {
            ...rawLead,
            firstName: trim(rawLead.firstName, 200),
            lastName: trim(rawLead.lastName, 200),
            email: trim(rawLead.email, 320),
            phone: trim(rawLead.phone, 32),
            externalId: trim(rawLead.externalId, 200),
            tags: Array.isArray(rawLead.tags) ? rawLead.tags : [],
            sourceMetadata: rawLead.sourceMetadata as { sentiment?: string } | undefined,
            recordingUrl: rawLead.recordingUrl,
            transcript: rawLead.transcript,
            leadSource: rawLead.leadSource,
            company: rawLead.company,
            jobTitle: rawLead.jobTitle,
            industry: rawLead.industry,
            source: trim(rawLead.source, 100),
            // transcript already capped to 50k below; leave that field alone here.
        };
        const { routing, campaign, qrTag } = data;

        // ── Service-role client ───────────────────────────────────
        const supabase = client();

        // The signed body carries the assignment generation as a decimal
        // string. A legacy sender is accepted only before the first numbered
        // event for a lead. The RPC serializes and authorizes the transition.
        const receiveOwnership = async (agentId: string, fields: Record<string, unknown> | null) => {
            const revision = data.assignmentRevision;
            if (
                typeof deliveryId !== 'string' ||
                !deliveryId ||
                (revision !== undefined && (typeof revision !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(revision)))
            ) {
                return jsonResponse({ error: 'Invalid delivery identity' }, 400);
            }
            const { data: outcome, error } = await supabase.rpc('receive_mktr_ownership', {
                p_external_id: lead.externalId,
                p_delivery_id: deliveryId,
                p_revision: revision ?? null,
                p_event: event,
                p_agent_id: agentId,
                p_fields: fields,
            });
            if (error) {
                if (error.code === 'P0001') return jsonResponse({ error: 'Assignment changed' }, 409);
                console.error('[receive-mktr-lead] Ownership write failed', error.code);
                return jsonResponse({ error: 'Failed to apply ownership event' }, 500);
            }
            return jsonResponse(outcome);
        };

        if (event === 'lead.unassigned') {
            if (typeof data.previousAgentId !== 'string' || !data.previousAgentId) {
                return jsonResponse({ error: 'Missing data.previousAgentId' }, 400);
            }
            return await receiveOwnership(data.previousAgentId, null);
        }

        // ── lead.suppressed (mktr tracker "propagate") ────────────
        // "Stop contacting the person behind this lead; keep the lead."
        // ONE atomic RPC does the monotonic merge (scope 'all' dominates,
        // repairs never duplicate activities). Unknown lead → the RPC stores
        // a TOMBSTONE and returns lead_found:false — deliveries are
        // unordered, so the suppression can legitimately arrive before its
        // lead; the insert path below consults the tombstone.
        // Contract: mktr-platform/docs/reference/webhook-propagation-contract.md
        if (event === 'lead.suppressed') {
            const sup = data?.suppression as { scope?: string; reason?: string; occurredAt?: string } | undefined;
            const scope = sup?.scope;
            const reason = sup?.reason ?? '';
            const occurredAt = sup?.occurredAt ? new Date(sup.occurredAt) : null;
            if (
                (scope !== 'marketing' && scope !== 'all') ||
                !['unsubscribe', 'complaint', 'admin', 'erasure'].includes(reason) ||
                !occurredAt ||
                isNaN(occurredAt.getTime())
            ) {
                return jsonResponse({ error: 'Malformed suppression payload' }, 400);
            }
            const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            const { data: result, error: rpcError } = await supabase.rpc('apply_mktr_lead_suppression', {
                p_source_name: 'mktr',
                p_external_id: lead.externalId,
                p_scope: scope,
                p_reason: reason,
                p_occurred_at: occurredAt.toISOString(),
                p_delivery_id: UUID_RE.test(String(deliveryId || '')) ? deliveryId : null,
            });
            if (rpcError) {
                console.error('[receive-mktr-lead] Suppression RPC error:', rpcError);
                return jsonResponse({ error: 'Failed to record suppression' }, 500);
            }
            return jsonResponse({ success: true, ...(result ?? {}) });
        }

        // ── lead.unsuppressed (resubscribe lift, contract §6) ─────
        // The person re-consented on the MKTR side (fresh verified agree-all).
        // Watermarked merge lives in the RPC: strictly-newer occurredAt wins,
        // marketing scope only — 'all' (erasure) never lifts.
        if (event === 'lead.unsuppressed') {
            const uns = data?.unsuppression as { scope?: string; reason?: string; occurredAt?: string } | undefined;
            const occurredAt = uns?.occurredAt ? new Date(uns.occurredAt) : null;
            if (uns?.scope !== 'marketing' || !occurredAt || isNaN(occurredAt.getTime())) {
                return jsonResponse({ error: 'Malformed unsuppression payload' }, 400);
            }
            const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            const { data: result, error: rpcError } = await supabase.rpc('apply_mktr_lead_unsuppression', {
                p_source_name: 'mktr',
                p_external_id: lead.externalId,
                p_occurred_at: occurredAt.toISOString(),
                p_delivery_id: UUID_RE.test(String(deliveryId || '')) ? deliveryId : null,
            });
            if (rpcError) {
                console.error('[receive-mktr-lead] Unsuppression RPC error:', rpcError);
                return jsonResponse({ error: 'Failed to record unsuppression' }, 500);
            }
            return jsonResponse({ success: true, ...(result ?? {}) });
        }

        // ── Resolve agent ─────────────────────────────────────────
        // An explicit id always wins. Preserve phone-only routing for
        // legacy creation events, and never fall back after a failed lookup.
        let agentId = routing?.agentExternalId;
        if (!agentId && event === 'lead.created' && routing?.agentPhone && data.assignmentRevision === undefined) {
            const { data: agent, error } = await supabase
                .from('users')
                .select('id')
                .eq('phone', routing.agentPhone.replace(/^\+/, ''))
                .maybeSingle();
            if (error) return jsonResponse({ error: 'Agent lookup failed' }, 500);
            agentId = agent?.id;
        }
        if (!agentId) return jsonResponse({ error: 'Missing or unknown recipient' }, 422);

        // ── Build notes from MKTR metadata ────────────────────────
        const noteParts: string[] = [];
        if (event === 'lead.created') {
            if (lead.company) noteParts.push(`Company: ${lead.company}`);
            if (lead.jobTitle) noteParts.push(`Title: ${lead.jobTitle}`);
            if (lead.industry) noteParts.push(`Industry: ${lead.industry}`);
        } else {
            // lead.assigned — different payload shape
            if (lead.leadSource) noteParts.push(`Source: ${lead.leadSource}`);
            if (lead.tags?.length) noteParts.push(`Tags: ${lead.tags.join(', ')}`);
            if (lead.sourceMetadata?.sentiment) noteParts.push(`Sentiment: ${lead.sourceMetadata.sentiment}`);
        }
        if (campaign?.name) noteParts.push(`Campaign: ${campaign.name}`);
        if (qrTag?.slug) noteParts.push(`QR: ${qrTag.slug}`);
        const notes = noteParts.length > 0 ? noteParts.join(' | ') : null;

        // ── Insert lead ───────────────────────────────────────────
        const fullName = [lead.firstName, lead.lastName].filter(Boolean).join(' ') || 'Unknown';

        // Persist exactly the signed channel verdicts. A pending or malformed
        // check never falls through as permission. Legacy events omit the block.
        const dnc = rawLead.dnc as Record<string, unknown> | null | undefined;
        if (dnc != null && (
            !['clear', 'registered', 'skipped'].includes(String(dnc.status)) ||
            typeof dnc.noVoiceCall !== 'boolean' || typeof dnc.noTextMessage !== 'boolean' ||
            typeof dnc.noFax !== 'boolean' ||
            (dnc.validUntil != null && (typeof dnc.validUntil !== 'string' ||
                !(Date.parse(dnc.validUntil) > Date.now())))
        )) {
            return jsonResponse({ error: 'Registry check unavailable or expired' }, 409);
        }
        return await receiveOwnership(agentId, {
            ...(dnc != null ? { dnc: {
                revision: data.assignmentRevision, status: dnc.status, noVoiceCall: dnc.noVoiceCall, noTextMessage: dnc.noTextMessage,
                noFax: dnc.noFax, validUntil: dnc.validUntil ?? null,
            } } : data.assignmentRevision === undefined ? {} : { dnc: dnc === null ? {
                revision: data.assignmentRevision, status: 'not_requested', noVoiceCall: false,
                noTextMessage: false, noFax: false, validUntil: null,
            } : null }),
            full_name: fullName,
            phone: lead.phone ? lead.phone.replace(/^\+/, '') : null,
            email: lead.email || null,
            notes,
            recording_url: lead.recordingUrl || null,
            transcript: lead.transcript ? String(lead.transcript).slice(0, 50000) : null,
            campaign: campaign?.name || null,
            routing_mode: routing?.mode || null,
        });
    } catch (err) {
        console.error('[receive-mktr-lead]', err);
        return jsonResponse({ error: 'Internal server error' }, 500);
    }
}
