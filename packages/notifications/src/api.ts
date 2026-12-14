import type {
  RequestContext,
  NotificationProposal,
  NotificationReceipt,
} from '@hi-harness/contracts';
export interface NotificationService {
  propose(context: RequestContext, input: NotificationProposal): Promise<NotificationReceipt>;
}
