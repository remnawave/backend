import { InfraBillingNodesNotificationsTask } from './crm/infra-billing-nodes-notifications/infra-billing-nodes-notifications.task';
import { ExportMetricsTask } from './export-metrics/export-metrics.task';
import { SyncMetricsTask } from './export-metrics/sync-metrics.task';
import { ResetNodeTrafficTask } from './reset-node-traffic/reset-node-traffic.service';
import { ReviewNodesTask } from './review-nodes/review-nodes.task';
import { SyncRemoteTemplatesTask } from './sync-remote-templates/sync-remote-templates.task';

export const JOBS_SERVICES = [
    ResetNodeTrafficTask,
    ReviewNodesTask,
    ExportMetricsTask,
    SyncMetricsTask,
    InfraBillingNodesNotificationsTask,
    SyncRemoteTemplatesTask,
];
