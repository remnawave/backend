import { SubscriptionTemplate } from '@prisma/client';

import { Injectable } from '@nestjs/common';

import { UniversalConverter } from '@common/converter/universalConverter';

import { SubscriptionTemplateEntity } from './entities/subscription-template.entity';

const modelToEntity = (model: SubscriptionTemplate): SubscriptionTemplateEntity => {
    return new SubscriptionTemplateEntity(model);
};

const entityToModel = (entity: SubscriptionTemplateEntity): SubscriptionTemplate => {
    return {
        uuid: entity.uuid,
        viewPosition: entity.viewPosition,
        name: entity.name,
        tags: entity.tags,
        templateType: entity.templateType,
        templateYaml: entity.templateYaml,
        templateJson: entity.templateJson,

        adminRevision: entity.adminRevision,
        remoteUrl: entity.remoteUrl,
        remoteUpdateIntervalMinutes: entity.remoteUpdateIntervalMinutes,
        remoteRevision: entity.remoteRevision,
        remoteStatus: entity.remoteStatus,
        remoteLastCheckedAt: entity.remoteLastCheckedAt,
        remoteLastSyncedAt: entity.remoteLastSyncedAt,
        remoteLastContentUpdatedAt: entity.remoteLastContentUpdatedAt,
        remoteNextSyncAt: entity.remoteNextSyncAt,
        remoteEtag: entity.remoteEtag,
        remoteLastModified: entity.remoteLastModified,
        remoteValidatorUrl: entity.remoteValidatorUrl,
        remoteContentSha256: entity.remoteContentSha256,
        remoteLastError: entity.remoteLastError,
        remoteFailureCount: entity.remoteFailureCount,

        createdAt: entity.createdAt,
        updatedAt: entity.updatedAt,
    };
};

@Injectable()
export class SubscriptionTemplateConverter extends UniversalConverter<
    SubscriptionTemplateEntity,
    SubscriptionTemplate
> {
    constructor() {
        super(modelToEntity, entityToModel);
    }
}
