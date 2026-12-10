import z from 'zod';

import {
    REMOTE_TEMPLATE_SYNC_STATUS,
    REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES,
    SUBSCRIPTION_TEMPLATE_TYPE,
} from '../constants';

export const SubscriptionTemplateRemoteSourceSchema = z.object({
    url: z.string().trim().url().max(2048),
    updateIntervalMinutes: z
        .number()
        .int()
        .min(REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.MIN)
        .max(REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.MAX),
});

export const SubscriptionTemplateRemoteStatusSchema = z.object({
    status: z.enum(REMOTE_TEMPLATE_SYNC_STATUS),
    lastCheckedAt: z.iso.datetime().nullable(),
    lastSyncedAt: z.iso.datetime().nullable(),
    lastContentUpdatedAt: z.iso.datetime().nullable(),
    nextSyncAt: z.iso.datetime().nullable(),
    lastError: z.string().nullable(),
});

export const SubscriptionTemplateSchema = z.object({
    uuid: z.uuid(),
    viewPosition: z.number().int(),
    name: z.string(),
    tags: z.array(z.string()),
    templateType: z.enum(SUBSCRIPTION_TEMPLATE_TYPE),
    templateJson: z.nullable(z.unknown()),
    encodedTemplateYaml: z.nullable(z.string()),
    remoteSource: z.nullable(SubscriptionTemplateRemoteSourceSchema).optional().default(null),
    remoteStatus: z.nullable(SubscriptionTemplateRemoteStatusSchema).optional().default(null),
});
