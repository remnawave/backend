import { SubscriptionTemplate } from '@prisma/client';

import { TSubscriptionTemplateType } from '@libs/contracts/constants';

export class SubscriptionTemplateEntity implements SubscriptionTemplate {
    uuid: string;
    viewPosition: number;
    name: string;
    tags: string[];
    templateType: TSubscriptionTemplateType;
    templateYaml: string | null;
    templateJson: object | null;

    adminRevision: number;

    remoteUrl: string | null;
    remoteUpdateIntervalMinutes: number | null;
    remoteRevision: number;
    remoteStatus: string | null;
    remoteLastCheckedAt: Date | null;
    remoteLastSyncedAt: Date | null;
    remoteLastContentUpdatedAt: Date | null;
    remoteNextSyncAt: Date | null;
    remoteEtag: string | null;
    remoteLastModified: string | null;
    remoteValidatorUrl: string | null;
    remoteContentSha256: string | null;
    remoteLastError: string | null;
    remoteFailureCount: number;

    createdAt: Date;
    updatedAt: Date;
    constructor(config: Partial<SubscriptionTemplate>) {
        Object.assign(this, config);
        return this;
    }
}
