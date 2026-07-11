/**
 * Signal + query definitions, kept in their own tiny module so BOTH the
 * workflow and the client can import them without the client pulling in the
 * whole workflow file. `defineSignal` / `defineQuery` are pure and safe to
 * import from a normal Node process (the client).
 */
import { defineSignal, defineQuery } from '@temporalio/workflow';
import type { AgentRunState, ApprovalDecision } from '../shared/types';

/** Human approves/rejects the pending launch_campaign proposal. */
export const approvalSignal = defineSignal<[ApprovalDecision]>('approvalDecision');

/** Live status + pending proposal, polled by the CLI. */
export const getStateQuery = defineQuery<AgentRunState>('getState');
