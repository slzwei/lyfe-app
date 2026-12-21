import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { contactPolicy } from '@/lib/leads/contactPolicy';
import { useSubmitGuard } from '@/hooks/useSubmitGuard';
import {
    addLeadActivity,
    addLeadNote,
    fetchLead,
    verifyMktrContact,
    fetchLeadActivities,
    fetchTeamAgents,
    reassignLead,
    updateLeadStatus,
} from '@/lib/leads';
import type { Lead } from '@/types/lead';
import type { LeadActivity, LeadStatus } from '@/types/lead';

interface UseLeadDetailParams {
    leadId: string | undefined;
    userId: string | undefined;
    userRole: string | undefined;
    fullName: string | undefined;
}

// ---------------------------------------------------------------------------
// Sub-hook: Note input UI state + save handler
// ---------------------------------------------------------------------------

interface UseLeadNoteParams {
    lead: Lead | null;
    userId: string | undefined;
    setActivities: React.Dispatch<React.SetStateAction<LeadActivity[]>>;
    setError: React.Dispatch<React.SetStateAction<string | null>>;
}

function useLeadNote({ lead, userId, setActivities, setError }: UseLeadNoteParams) {
    const [showNoteInput, setShowNoteInput] = useState(false);
    const [noteText, setNoteText] = useState('');
    const { isSubmitting: isSavingNote, guard: noteGuard } = useSubmitGuard();

    const handleAddNote = useCallback(
        () =>
            noteGuard(async () => {
                if (!noteText.trim() || !userId || !lead) return;

                const { data, error } = await addLeadNote(lead.id, noteText.trim(), userId);

                if (data) {
                    setActivities((prev) => [data, ...prev]);
                    setNoteText('');
                    setShowNoteInput(false);
                } else if (error) {
                    setError('Failed to add note');
                    if (__DEV__) console.error('Failed to add note:', error);
                }
            }),
        [noteGuard, noteText, userId, lead, setActivities, setError],
    );

    return { showNoteInput, setShowNoteInput, noteText, setNoteText, isSavingNote, handleAddNote };
}

// ---------------------------------------------------------------------------
// Sub-hook: Status picker UI state + optimistic update
// ---------------------------------------------------------------------------

interface UseLeadStatusParams {
    lead: Lead | null;
    userId: string | undefined;
    currentStatus: LeadStatus;
    setCurrentStatus: React.Dispatch<React.SetStateAction<LeadStatus>>;
    setActivities: React.Dispatch<React.SetStateAction<LeadActivity[]>>;
    setError: React.Dispatch<React.SetStateAction<string | null>>;
}

function useLeadStatus({
    lead,
    userId,
    currentStatus,
    setCurrentStatus,
    setActivities,
    setError,
}: UseLeadStatusParams) {
    const [showStatusPicker, setShowStatusPicker] = useState(false);
    const [isUpdatingStatus, setIsUpdatingStatus] = useState(false);

    const handleChangeStatus = useCallback(
        async (newStatus: LeadStatus): Promise<boolean> => {
            if (!lead || newStatus === currentStatus || !userId) return false;

            const previousStatus = currentStatus;

            setCurrentStatus(newStatus);
            setShowStatusPicker(false);
            setIsUpdatingStatus(true);

            const { error } = await updateLeadStatus(lead.id, newStatus, previousStatus, userId);
            setIsUpdatingStatus(false);

            if (!error) {
                const { data: updatedActivities } = await fetchLeadActivities(lead.id);
                if (updatedActivities) setActivities(updatedActivities);
                return true;
            }
            setCurrentStatus(previousStatus);
            setError('Failed to update status');
            if (__DEV__) console.error('Failed to update status:', error);
            return false;
        },
        [lead, currentStatus, userId, setCurrentStatus, setActivities, setError],
    );

    return { showStatusPicker, setShowStatusPicker, isUpdatingStatus, handleChangeStatus };
}

// ---------------------------------------------------------------------------
// Sub-hook: Reassignment modal + agent fetch + optimistic update
// ---------------------------------------------------------------------------

interface UseLeadReassignParams {
    lead: Lead | null;
    userId: string | undefined;
    userRole: string | undefined;
    fullName: string | undefined;
    setActivities: React.Dispatch<React.SetStateAction<LeadActivity[]>>;
}

function useLeadReassign({ lead, userId, userRole, fullName, setActivities }: UseLeadReassignParams) {
    const [showReassignModal, setShowReassignModal] = useState(false);
    const [reassignAgents, setReassignAgents] = useState<{ id: string; full_name: string }[]>([]);
    const [allAgents, setAllAgents] = useState<{ id: string; full_name: string }[]>([]);
    const [isReassigning, setIsReassigning] = useState(false);

    const handleOpenReassign = useCallback(async () => {
        if (!lead || lead.source_name === 'mktr') return;
        if (userId && lead) {
            const { data } = await fetchTeamAgents(userId, userRole);
            setAllAgents(data);
            setReassignAgents(data.filter((a) => a.id !== lead.assigned_to));
        }
        setShowReassignModal(true);
    }, [userId, userRole, lead]);

    const handleReassign = useCallback(
        async (toAgent: { id: string; full_name: string }) => {
            if (!lead || !userId || lead.source_name === 'mktr') return;
            const fromId = lead.assigned_to;
            const fromAgent = allAgents.find((a) => a.id === fromId);
            const fromName = fromAgent?.full_name || null;

            const newActivity: LeadActivity = {
                id: `a_${Date.now()}`,
                lead_id: lead.id,
                user_id: userId,
                type: 'reassignment',
                description: null,
                metadata: {
                    from_agent_id: fromId,
                    to_agent_id: toAgent.id,
                    from_agent_name: fromName,
                    to_agent_name: toAgent.full_name,
                },
                created_at: new Date().toISOString(),
                actor_name: fullName || undefined,
            };

            setShowReassignModal(false);

            setIsReassigning(true);
            const { error } = await reassignLead(
                lead.id,
                toAgent.id,
                fromId,
                fromName ?? '',
                toAgent.full_name,
                userId,
            );
            setIsReassigning(false);
            if (!error) {
                setActivities((prev) => [newActivity, ...prev]);
            } else {
                if (__DEV__) console.error('Failed to reassign:', error);
            }
        },
        [lead, userId, fullName, setActivities, allAgents],
    );

    return {
        showReassignModal,
        setShowReassignModal,
        reassignAgents,
        isReassigning,
        handleOpenReassign,
        handleReassign,
    };
}

// ---------------------------------------------------------------------------
// Main hook — composes sub-hooks, single public import point
// ---------------------------------------------------------------------------

export function useLeadDetail({ leadId, userId, userRole, fullName }: UseLeadDetailParams) {
    const [loaded, setLoaded] = useState<{ row: Lead; account: string } | null>(null);
    const account = JSON.stringify([leadId, userId, userRole]);
    const lead = loaded?.account === account ? loaded.row : null;
    const generation = useRef(0);
    const pendingTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const active = useRef(AppState.currentState == null || AppState.currentState === 'active');
    const [activities, setActivities] = useState<LeadActivity[]>([]);
    const [currentStatus, setCurrentStatus] = useState<LeadStatus>('new');
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const forget = useCallback(() => {
        generation.current++;
        clearTimeout(pendingTimeout.current);
        setLoaded(null);
        setActivities([]);
        setCurrentStatus('new');
    }, []);

    const loadData = useCallback(async () => {
        if (!leadId || !active.current) return;
        const request = ++generation.current;
        const fail = () => {
            if (request !== generation.current) return;
            forget();
            setError('Failed to load lead details');
            setIsLoading(false);
        };
        if (!userId) return fail();
        clearTimeout(pendingTimeout.current);
        const timeout = setTimeout(fail, 8000);
        pendingTimeout.current = timeout;
        try {
            const [result, history] = await Promise.all([fetchLead(leadId), fetchLeadActivities(leadId)]);
            if (request !== generation.current) return;
            if (result.error || !result.data || result.data.id !== leadId) return fail();
            setError(null);
            setLoaded({ row: result.data, account });
            setCurrentStatus(result.data.status);
            setActivities(history.error ? [] : history.data || []);
            setIsLoading(false);
        } catch {
            fail();
        } finally {
            clearTimeout(timeout);
        }
    }, [leadId, userId, account, forget]);

    useEffect(() => {
        forget();
        setIsLoading(true);
        void loadData();
        const subscription = AppState.addEventListener('change', (state) => {
            active.current = state === 'active';
            forget();
            setIsLoading(true);
            if (active.current) void loadData();
        });
        return () => {
            generation.current++;
            clearTimeout(pendingTimeout.current);
            subscription.remove();
        };
    }, [loadData, forget]);

    useEffect(() => {
        if (lead?.source_name !== 'mktr') return;
        const timer = setInterval(() => { void loadData(); }, 10000);
        return () => clearInterval(timer);
    }, [lead?.source_name, loadData]);

    // A rendered button is not authority to launch the dialer. Re-read on
    // every MKTR contact and invalidate a response that crossed an app switch.
    const authorizeContact = useCallback(async (channel: 'call' | 'whatsapp') => {
        if (!lead || !active.current || !contactPolicy(lead)[channel]) return null;
        if (lead.source_name !== 'mktr') return lead.phone;
        const request = generation.current;
        const fresh = await fetchLead(lead.id).catch(() => null);
        if (request !== generation.current || !active.current) return null;
        const row = fresh?.data;
        if (!row || fresh?.error || row.source_name !== 'mktr' || row.id !== lead.id ||
            row.assigned_to !== lead.assigned_to || row.phone !== lead.phone) {
            forget();
            setError('Lead access changed. Refresh before contacting.');
            return null;
        }
        setLoaded({ row, account });
        if (!contactPolicy(row)[channel]) return null;
        const allowed = await verifyMktrContact(row, channel).catch(() => false);
        if (request !== generation.current || !active.current) return null;
        if (!allowed || !contactPolicy(row)[channel]) {
            forget();
            setError('MKTR could not confirm contact permission. Refresh before contacting.');
            return null;
        }
        return row.phone;
    }, [lead, account, forget]);

    const logActivity = useCallback(
        async (type: 'call' | 'whatsapp', description: string, metadata: Record<string, any>) => {
            if (!lead) return;
            const optimistic: LeadActivity = {
                id: `a_${Date.now()}`,
                lead_id: lead.id,
                user_id: userId || 'me',
                type,
                description,
                metadata,
                created_at: new Date().toISOString(),
                actor_name: fullName || undefined,
            };
            setActivities((prev) => [optimistic, ...prev]);
            if (userId) {
                const { error } = await addLeadActivity(lead.id, userId, type, description, metadata);
                if (error) {
                    // Rollback optimistic entry
                    setActivities((prev) => prev.filter((a) => a.id !== optimistic.id));
                    if (__DEV__) console.error('Failed to log activity:', error);
                }
            }
        },
        [lead, userId, fullName],
    );

    const noteState = useLeadNote({ lead, userId, setActivities, setError });
    const statusState = useLeadStatus({ lead, userId, currentStatus, setCurrentStatus, setActivities, setError });
    const reassignState = useLeadReassign({ lead, userId, userRole, fullName, setActivities });

    return {
        lead,
        activities: lead ? activities : [],
        authorizeContact,
        currentStatus,
        isLoading,
        error,
        setError,
        loadData,
        logActivity,
        handleChangeStatus: statusState.handleChangeStatus,
        handleAddNote: noteState.handleAddNote,
        handleOpenReassign: reassignState.handleOpenReassign,
        handleReassign: reassignState.handleReassign,
        showReassignModal: reassignState.showReassignModal,
        setShowReassignModal: reassignState.setShowReassignModal,
        reassignAgents: reassignState.reassignAgents,
        isReassigning: reassignState.isReassigning,
        showNoteInput: noteState.showNoteInput,
        setShowNoteInput: noteState.setShowNoteInput,
        noteText: noteState.noteText,
        setNoteText: noteState.setNoteText,
        isSavingNote: noteState.isSavingNote,
        showStatusPicker: statusState.showStatusPicker,
        setShowStatusPicker: statusState.setShowStatusPicker,
        isUpdatingStatus: statusState.isUpdatingStatus,
    };
}
