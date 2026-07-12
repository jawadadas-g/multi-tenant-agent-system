/**
 * Signal + query definitions, kept in their own tiny module so BOTH the
 * workflow and the gateway can import them without the gateway pulling in the
 * whole workflow file. `defineSignal` / `defineQuery` are pure and safe to
 * import from a normal Node process (the gateway's Temporal client).
 */
import { defineSignal, defineQuery } from '@temporalio/workflow';
import type { AgentRunState, ApprovalDecision } from '../shared/types';

/** Human approves/rejects the oldest pending gated-tool proposal. */
export const approvalSignal = defineSignal<[ApprovalDecision]>('approvalDecision');

/** Live status + pending proposals (fine-grained; the DB is the API's source
 *  of truth, this query remains for debugging/ops). */
export const getStateQuery = defineQuery<AgentRunState>('getState');
