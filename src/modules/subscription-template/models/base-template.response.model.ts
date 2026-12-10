import {
    REMOTE_TEMPLATE_SYNC_STATUS,
    REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES,
    TRemoteTemplateSyncStatus,
    TSubscriptionTemplateType,
} from '@libs/contracts/constants';

import { SubscriptionTemplateEntity } from '../entities/subscription-template.entity';

const VALID_SYNC_STATUSES = new Set<string>(Object.values(REMOTE_TEMPLATE_SYNC_STATUS));

function normalizeSyncStatus(status: string | null | undefined): TRemoteTemplateSyncStatus {
    if (status && VALID_SYNC_STATUSES.has(status)) {
        return status as TRemoteTemplateSyncStatus;
    }
    return REMOTE_TEMPLATE_SYNC_STATUS.PENDING;
}

export class BaseTemplateResponseModel {
    public uuid: string;
    public viewPosition: number;
    public name: string;
    public tags: string[];
    public templateType: TSubscriptionTemplateType;
    public templateJson: object | null;
    public encodedTemplateYaml: string | null;
    public remoteSource: {
        url: string;
        updateIntervalMinutes: number;
    } | null;
    public remoteStatus: {
        status: TRemoteTemplateSyncStatus;
        lastCheckedAt: string | null;
        lastSyncedAt: string | null;
        lastContentUpdatedAt: string | null;
        nextSyncAt: string | null;
        lastError: string | null;
    } | null;

    constructor(entity: SubscriptionTemplateEntity) {
        this.uuid = entity.uuid;
        this.viewPosition = entity.viewPosition;
        this.name = entity.name;
        this.tags = entity.tags;
        this.templateType = entity.templateType;
        this.templateJson = entity.templateJson ?? null;
        this.encodedTemplateYaml = entity.templateYaml
            ? Buffer.from(entity.templateYaml, 'utf8').toString('base64')
            : null;

        if (entity.remoteUrl) {
            this.remoteSource = {
                url: entity.remoteUrl,
                updateIntervalMinutes:
                    entity.remoteUpdateIntervalMinutes ??
                    REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.DEFAULT,
            };
            this.remoteStatus = {
                status: normalizeSyncStatus(entity.remoteStatus),
                lastCheckedAt: entity.remoteLastCheckedAt
                    ? entity.remoteLastCheckedAt.toISOString()
                    : null,
                lastSyncedAt: entity.remoteLastSyncedAt
                    ? entity.remoteLastSyncedAt.toISOString()
                    : null,
                lastContentUpdatedAt: entity.remoteLastContentUpdatedAt
                    ? entity.remoteLastContentUpdatedAt.toISOString()
                    : null,
                nextSyncAt: entity.remoteNextSyncAt ? entity.remoteNextSyncAt.toISOString() : null,
                lastError: entity.remoteLastError ?? null,
            };
        } else {
            this.remoteSource = null;
            this.remoteStatus = null;
        }
    }
}
