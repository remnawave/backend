import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library';
import { load } from 'js-yaml';

import { Injectable, Logger } from '@nestjs/common';

import { RawCacheService } from '@common/raw-cache';
import { fail, ok, TResult } from '@common/types';
import { YAML_MERGE_SCHEMA } from '@common/utils';
import {
    CACHE_KEYS,
    ERRORS,
    REMOTE_TEMPLATE_SYNC_STATUS,
    SUBSCRIPTION_TEMPLATE_TYPE,
    TSubscriptionTemplateType,
} from '@libs/contracts/constants';
import { RemnawaveInjectorSchema } from '@libs/contracts/models';

import {
    DEFAULT_TEMPLATE_CLASH,
    DEFAULT_TEMPLATE_MIHOMO,
    DEFAULT_TEMPLATE_SINGBOX,
    DEFAULT_TEMPLATE_STASH,
    DEFAULT_TEMPLATE_XRAY_JSON,
} from './constants';
import { ReorderSubscriptionTemplatesBodyDto } from './dtos';
import { SubscriptionTemplateEntity } from './entities/subscription-template.entity';
import { BaseTemplateResponseModel } from './models/base-template.response.model';
import { GetSubscriptionTemplatesResponseModel } from './models/get-templates.response.model';
import {
    checkObjectSafety,
    computeNextSyncAt,
    isSafeRegexPattern,
    isValidRemoteUpdateIntervalMinutes,
    RemoteTemplateSyncService,
    sanitizeRemoteSyncError,
    validateAndNormalizeRemoteTemplateUrl,
    validateXrayJsonTemplate,
} from './remote';
import { SubscriptionTemplateRepository } from './repositories/subscription-template.repository';
import { SubscriptionTemplateCacheService } from './subscription-template-cache.service';

const DEFAULT_TEMPLATE_NAME = 'Default';

@Injectable()
export class SubscriptionTemplateService {
    private readonly logger = new Logger(SubscriptionTemplateService.name);

    constructor(
        private readonly subscriptionTemplateRepository: SubscriptionTemplateRepository,
        private readonly rawCacheService: RawCacheService,
        private readonly cacheService: SubscriptionTemplateCacheService,
        private readonly remoteTemplateSyncService: RemoteTemplateSyncService,
    ) {}

    public async getAllTemplates(): Promise<TResult<GetSubscriptionTemplatesResponseModel>> {
        try {
            const templates = await this.subscriptionTemplateRepository.getAllTemplates(false);

            return ok(new GetSubscriptionTemplatesResponseModel(templates, templates.length));
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.GET_ALL_SUBSCRIPTION_TEMPLATES_ERROR);
        }
    }

    public async getTemplateByUuid(uuid: string): Promise<TResult<BaseTemplateResponseModel>> {
        try {
            const template = await this.subscriptionTemplateRepository.findByUUID(uuid);

            if (!template) {
                return fail(ERRORS.SUBSCRIPTION_TEMPLATE_NOT_FOUND);
            }

            return ok(new BaseTemplateResponseModel(template));
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.GET_SUBSCRIPTION_TEMPLATE_BY_UUID_ERROR);
        }
    }

    public async updateTemplate(
        uuid: string,
        name: string | undefined,
        templateJson: object | undefined,
        encodedTemplateYaml: string | undefined,
        remoteSource?: { url: string; updateIntervalMinutes: number } | null,
    ): Promise<TResult<BaseTemplateResponseModel>> {
        try {
            const template = await this.subscriptionTemplateRepository.findByUUID(uuid);

            if (!template) {
                return fail(ERRORS.SUBSCRIPTION_TEMPLATE_NOT_FOUND);
            }

            if (name && name === DEFAULT_TEMPLATE_NAME) {
                return fail(ERRORS.RESERVED_TEMPLATE_NAME);
            }

            const isYamlTemplate =
                template.templateType === 'MIHOMO' ||
                template.templateType === 'STASH' ||
                template.templateType === 'CLASH';

            const isJsonTemplate =
                template.templateType === 'XRAY_JSON' || template.templateType === 'SINGBOX';

            if (isYamlTemplate && templateJson !== undefined) {
                return fail(ERRORS.TEMPLATE_JSON_NOT_ALLOWED_FOR_YAML_TEMPLATE);
            }

            if (isJsonTemplate && encodedTemplateYaml !== undefined) {
                return fail(ERRORS.TEMPLATE_YAML_NOT_ALLOWED_FOR_JSON_TEMPLATE);
            }

            if (encodedTemplateYaml !== undefined && templateJson !== undefined) {
                return fail(ERRORS.TEMPLATE_JSON_AND_YAML_CANNOT_BE_UPDATED_SIMULTANEOUSLY);
            }

            if (remoteSource !== undefined && remoteSource !== null) {
                if (template.templateType !== SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON) {
                    return fail(ERRORS.REMOTE_TEMPLATE_ONLY_FOR_XRAY_JSON);
                }

                if (templateJson !== undefined || encodedTemplateYaml !== undefined) {
                    return fail(ERRORS.REMOTE_TEMPLATE_CANNOT_BE_EDITED_MANUALLY);
                }

                if (!isValidRemoteUpdateIntervalMinutes(remoteSource.updateIntervalMinutes)) {
                    return fail(
                        ERRORS.INVALID_REMOTE_TEMPLATE_URL.withMessage(
                            'Remote template update interval must be between 15 and 1440 minutes',
                        ),
                    );
                }
            } else if (
                remoteSource === undefined &&
                template.remoteUrl !== null &&
                (templateJson !== undefined || encodedTemplateYaml !== undefined)
            ) {
                return fail(ERRORS.REMOTE_TEMPLATE_CANNOT_BE_EDITED_MANUALLY);
            }

            if (isJsonTemplate && templateJson && typeof templateJson === 'object') {
                const safetyError = checkObjectSafety(templateJson);
                if (safetyError) {
                    return fail(ERRORS.INVALID_XRAY_JSON_TEMPLATE.withMessage(safetyError));
                }
            }

            if (
                isJsonTemplate &&
                templateJson &&
                typeof templateJson === 'object' &&
                'remnawave' in templateJson
            ) {
                const result = await RemnawaveInjectorSchema.safeParseAsync(templateJson.remnawave);
                if (!result.success) {
                    return fail(ERRORS.INVALID_REMNAWAVE_INJECTOR);
                }
                for (const injector of result.data?.injectHosts ?? []) {
                    if (
                        (injector.selector.type === 'remarkRegex' ||
                            injector.selector.type === 'tagRegex') &&
                        typeof injector.selector.pattern === 'string' &&
                        !isSafeRegexPattern(injector.selector.pattern)
                    ) {
                        this.logger.error(
                            `Invalid or unsafe regex pattern for injectHosts entry: ${sanitizeRemoteSyncError(injector.selector.pattern)}`,
                        );
                        return fail(ERRORS.INVALID_REMNAWAVE_INJECTOR);
                    }

                    if (
                        !injector.tagPrefix &&
                        !injector.useHostRemarkAsTag &&
                        !injector.useHostTagAsTag
                    ) {
                        this.logger.error(
                            'At least one of tagPrefix, useHostRemarkAsTag, or useHostTagAsTag must be provided for injectHosts entry',
                        );
                        return fail(ERRORS.INVALID_REMNAWAVE_INJECTOR);
                    }
                }
            }

            if (
                template.templateType === SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON &&
                templateJson !== undefined
            ) {
                const xrayValidation = validateXrayJsonTemplate(templateJson, {
                    strictReferences: false,
                    requireRecognizedSection: false,
                });
                if (!xrayValidation.ok) {
                    return fail(
                        ERRORS.INVALID_XRAY_JSON_TEMPLATE.withMessage(xrayValidation.reason),
                    );
                }
            }

            const remotePatch: Partial<SubscriptionTemplateEntity> & {
                incrementRemoteRevision?: boolean;
            } = {};

            if (remoteSource !== undefined && remoteSource !== null) {
                const urlCheck = validateAndNormalizeRemoteTemplateUrl(remoteSource.url);
                if (!urlCheck.ok) {
                    return fail(ERRORS.INVALID_REMOTE_TEMPLATE_URL.withMessage(urlCheck.reason));
                }

                const urlChanged = urlCheck.originalUrl !== template.remoteUrl;
                const intervalChanged =
                    remoteSource.updateIntervalMinutes !== template.remoteUpdateIntervalMinutes;

                if (urlChanged) {
                    remotePatch.remoteUrl = urlCheck.originalUrl;
                    remotePatch.remoteUpdateIntervalMinutes = remoteSource.updateIntervalMinutes;
                    remotePatch.incrementRemoteRevision = true;
                    remotePatch.remoteStatus = REMOTE_TEMPLATE_SYNC_STATUS.PENDING;
                    remotePatch.remoteNextSyncAt = new Date();
                    remotePatch.remoteEtag = null;
                    remotePatch.remoteLastModified = null;
                    remotePatch.remoteContentSha256 = null;
                    remotePatch.remoteLastError = null;
                    remotePatch.remoteFailureCount = 0;
                } else if (intervalChanged) {
                    remotePatch.remoteUpdateIntervalMinutes = remoteSource.updateIntervalMinutes;
                    remotePatch.remoteNextSyncAt = template.remoteLastCheckedAt
                        ? computeNextSyncAt(
                              template.remoteLastCheckedAt,
                              remoteSource.updateIntervalMinutes,
                              { jitterRatio: 0 },
                          )
                        : new Date();
                }
            } else if (remoteSource === null && template.remoteUrl !== null) {
                remotePatch.remoteUrl = null;
                remotePatch.remoteUpdateIntervalMinutes = null;
                remotePatch.incrementRemoteRevision = true;
                remotePatch.remoteStatus = null;
                remotePatch.remoteLastCheckedAt = null;
                remotePatch.remoteLastSyncedAt = null;
                remotePatch.remoteLastContentUpdatedAt = null;
                remotePatch.remoteNextSyncAt = null;
                remotePatch.remoteEtag = null;
                remotePatch.remoteLastModified = null;
                remotePatch.remoteContentSha256 = null;
                remotePatch.remoteLastError = null;
                remotePatch.remoteFailureCount = 0;
            }

            const isRenamed = Boolean(name && name !== template.name);
            const externalSquadUuids = isRenamed
                ? await this.subscriptionTemplateRepository.findExternalSquadUuidsByTemplateUuid(
                      template.uuid,
                  )
                : [];

            const updatedTemplate = await this.subscriptionTemplateRepository.update({
                uuid: template.uuid,
                name: name ?? undefined,
                templateJson: templateJson ?? undefined,
                templateYaml: encodedTemplateYaml
                    ? Buffer.from(encodedTemplateYaml, 'base64').toString('utf8')
                    : undefined,
                ...remotePatch,
            });

            if (isRenamed || templateJson !== undefined || encodedTemplateYaml !== undefined) {
                await this.cacheService.invalidateTemplateCaches({
                    uuid: template.uuid,
                    templateType: template.templateType,
                    names: [template.name, updatedTemplate.name],
                    externalSquadUuids,
                });
            }

            return ok(new BaseTemplateResponseModel(updatedTemplate));
        } catch (error) {
            this.logger.error(error);

            if (
                error instanceof PrismaClientKnownRequestError &&
                error.code === 'P2002' &&
                error.meta?.modelName === 'SubscriptionTemplates' &&
                Array.isArray(error.meta.target)
            ) {
                const fields = error.meta.target as string[];
                if (fields.includes('name')) {
                    return fail(ERRORS.TEMPLATE_NAME_ALREADY_EXISTS_FOR_THIS_TYPE);
                }
            }

            return fail(ERRORS.UPDATE_SUBSCRIPTION_TEMPLATE_ERROR);
        }
    }

    public async syncRemoteTemplate(uuid: string): Promise<TResult<BaseTemplateResponseModel>> {
        const result = await this.remoteTemplateSyncService.syncTemplate(uuid, {
            trigger: 'manual',
        });

        if (!result.isOk) {
            return result;
        }

        if (!result.response) {
            return fail(ERRORS.SYNC_REMOTE_SUBSCRIPTION_TEMPLATE_ERROR);
        }

        return ok(result.response);
    }

    public async deleteTemplate(uuid: string): Promise<TResult<boolean>> {
        try {
            const template = await this.subscriptionTemplateRepository.findByUUID(uuid);

            if (!template) {
                return fail(ERRORS.SUBSCRIPTION_TEMPLATE_NOT_FOUND);
            }

            if (template.name === DEFAULT_TEMPLATE_NAME) {
                return fail(ERRORS.RESERVED_TEMPLATE_CANNOT_BE_DELETED);
            }

            const externalSquadUuids =
                await this.subscriptionTemplateRepository.findExternalSquadUuidsByTemplateUuid(
                    uuid,
                );

            await this.subscriptionTemplateRepository.deleteByUUID(uuid);

            await this.cacheService.invalidateTemplateCaches({
                uuid: template.uuid,
                templateType: template.templateType,
                names: [template.name],
                externalSquadUuids,
            });

            return ok(true);
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.DELETE_SUBSCRIPTION_TEMPLATE_ERROR);
        }
    }

    public async createTemplate(
        name: string,
        templateType: TSubscriptionTemplateType,
    ): Promise<TResult<BaseTemplateResponseModel>> {
        try {
            if (name === DEFAULT_TEMPLATE_NAME) {
                return fail(ERRORS.RESERVED_TEMPLATE_NAME);
            }

            if (templateType === 'XRAY_BASE64') {
                return fail(ERRORS.TEMPLATE_TYPE_NOT_ALLOWED);
            }

            let templateJson = undefined;
            let templateYaml = undefined;
            switch (templateType) {
                case 'CLASH':
                    templateYaml = DEFAULT_TEMPLATE_CLASH;
                    break;
                case 'MIHOMO':
                    templateYaml = DEFAULT_TEMPLATE_MIHOMO;
                    break;
                case 'STASH':
                    templateYaml = DEFAULT_TEMPLATE_STASH;
                    break;
                case 'SINGBOX':
                    templateJson = DEFAULT_TEMPLATE_SINGBOX;
                    break;
                case 'XRAY_JSON':
                    templateJson = DEFAULT_TEMPLATE_XRAY_JSON;
                    break;
            }

            const templateEntity = new SubscriptionTemplateEntity({
                name,
                templateType,
                templateJson,
                templateYaml,
            });

            const template = await this.subscriptionTemplateRepository.create(templateEntity);

            return ok(new BaseTemplateResponseModel(template));
        } catch (error) {
            this.logger.error(error);

            if (
                error instanceof PrismaClientKnownRequestError &&
                error.code === 'P2002' &&
                error.meta?.modelName === 'SubscriptionTemplates' &&
                Array.isArray(error.meta.target)
            ) {
                const fields = error.meta.target as string[];
                if (fields.includes('name')) {
                    return fail(ERRORS.TEMPLATE_NAME_ALREADY_EXISTS_FOR_THIS_TYPE);
                }
            }

            return fail(ERRORS.CREATE_SUBSCRIPTION_TEMPLATE_ERROR);
        }
    }

    public async reorderSubscriptionTemplates(
        dto: ReorderSubscriptionTemplatesBodyDto,
    ): Promise<TResult<GetSubscriptionTemplatesResponseModel>> {
        try {
            await this.subscriptionTemplateRepository.reorderMany(dto.items);

            return await this.getAllTemplates();
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.GENERIC_REORDER_ERROR);
        }
    }

    public async getJsonTemplateByType(templateType: TSubscriptionTemplateType): Promise<object> {
        try {
            const template =
                await this.subscriptionTemplateRepository.findFirstByTemplateType(templateType);

            if (!template || !template.templateJson) {
                throw new Error('Templates not found');
            }

            return template.templateJson;
        } catch (error) {
            this.logger.error(error);
            throw new Error('Failed to get template');
        }
    }

    public async getYamlTemplateByType(templateType: TSubscriptionTemplateType): Promise<string> {
        try {
            const template =
                await this.subscriptionTemplateRepository.findFirstByTemplateType(templateType);

            if (!template || !template.templateYaml) {
                throw new Error('Template not found');
            }

            return template.templateYaml;
        } catch (error) {
            this.logger.error(error);
            throw new Error('Failed to get template');
        }
    }

    public async getCachedTemplateByType(
        type: TSubscriptionTemplateType,
        name: string = DEFAULT_TEMPLATE_NAME,
    ): Promise<object> {
        const cached = await this.rawCacheService.get<object>(
            CACHE_KEYS.SUBSCRIPTION_TEMPLATE(name, type),
            true,
        );

        if (cached) {
            return cached;
        }

        const template =
            await this.subscriptionTemplateRepository.getTemplateByNameAndTypeOrGetDefault(
                name,
                type,
            );

        if (!template) {
            this.logger.error(
                `Template not found: ${name} ${type}! Database modification detected. Restart Remnawave!`,
            );

            throw new Error('Template not found');
        }
        let templateContent: unknown | object | null = null;
        switch (template.templateType) {
            case 'MIHOMO':
            case 'STASH':
            case 'CLASH':
                templateContent = load(template.templateYaml!, {
                    schema: YAML_MERGE_SCHEMA,
                    maxAliases: -1,
                    maxTotalMergeKeys: -1,
                });
                break;
            case 'SINGBOX':
            case 'XRAY_JSON':
                templateContent = template.templateJson;
                break;
        }

        await this.rawCacheService.set(
            CACHE_KEYS.SUBSCRIPTION_TEMPLATE(name, type),
            templateContent,
            3_600,
        );

        if (!templateContent) {
            this.logger.error(
                `Template content is null: ${name} ${type}! Database modification detected. Restart Remnawave!`,
            );

            throw new Error('Template content is null');
        }

        return templateContent;
    }

    public async getTags(): Promise<TResult<string[]>> {
        try {
            const tags = await this.subscriptionTemplateRepository.findAllTags();

            return ok(tags);
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.GET_ENTITY_TAGS_ERROR);
        }
    }

    public async setTags(uuid: string, tags: string[]): Promise<TResult<string[]>> {
        try {
            const updated = await this.subscriptionTemplateRepository.setTags(uuid, tags);

            return ok(updated);
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.SET_ENTITY_TAGS_ERROR);
        }
    }
}
