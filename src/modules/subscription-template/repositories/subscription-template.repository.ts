import { TransactionHost } from '@nestjs-cls/transactional';
import { TransactionalAdapterPrisma } from '@nestjs-cls/transactional-adapter-prisma';
import { Prisma } from '@prisma/client';
import { sql } from 'kysely';

import { Injectable } from '@nestjs/common';

import { TxKyselyService } from '@common/database/tx-kysely.service';
import { values } from '@common/helpers/kysely/values';
import {
    REMOTE_TEMPLATE_SYNC_STATUS,
    REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES,
    SUBSCRIPTION_TEMPLATE_TYPE,
    TSubscriptionTemplateType,
} from '@libs/contracts/constants';

import { SubscriptionTemplateEntity } from '../entities/subscription-template.entity';
import { computeIntervalEditNextSyncAt } from '../remote/remote-template-backoff.util';
import { SubscriptionTemplateConverter } from '../subscription-template.converter';

export interface UpdateRemoteSyncStateCasParams {
    uuid: string;
    expectedRemoteUrl: string;
    expectedRevision: number;
    data: Prisma.SubscriptionTemplateUpdateManyMutationInput;
    extraWhere?: Prisma.SubscriptionTemplateWhereInput;
    nextSyncAt?: (intervalMinutes: number) => Date;
}

@Injectable()
export class SubscriptionTemplateRepository {
    constructor(
        private readonly prisma: TransactionHost<TransactionalAdapterPrisma>,
        private readonly converter: SubscriptionTemplateConverter,
        private readonly qb: TxKyselyService,
    ) {}

    public async create(entity: SubscriptionTemplateEntity): Promise<SubscriptionTemplateEntity> {
        const model = this.converter.fromEntityToPrismaModel(entity);
        const result = await this.prisma.tx.subscriptionTemplate.create({
            data: {
                ...model,
                templateJson: model.templateJson as Prisma.InputJsonValue,
            },
        });

        return this.converter.fromPrismaModelToEntity(result);
    }

    public async findByUUID(uuid: string): Promise<null | SubscriptionTemplateEntity> {
        const result = await this.prisma.tx.subscriptionTemplate.findUnique({
            where: { uuid },
        });
        if (!result) {
            return null;
        }
        return this.converter.fromPrismaModelToEntity(result);
    }

    public async updateAdminIfUnchanged(
        uuid: string,
        expectedAdminRevision: number,
        data: Prisma.SubscriptionTemplateUpdateManyMutationInput,
        rescheduleInterval?: number,
    ): Promise<SubscriptionTemplateEntity | null> {
        const update = async () => {
            const [updated] = await this.prisma.tx.subscriptionTemplate.updateManyAndReturn({
                where: { uuid, adminRevision: expectedAdminRevision },
                data: { ...data, adminRevision: { increment: 1 } },
            });
            if (!updated) return null;

            // UPDATE holds the row lock until the interval edit and its schedule commit together.
            if (
                rescheduleInterval !== undefined &&
                updated.remoteStatus !== REMOTE_TEMPLATE_SYNC_STATUS.SYNCING
            ) {
                const rescheduled = await this.prisma.tx.subscriptionTemplate.update({
                    where: { uuid },
                    data: {
                        remoteNextSyncAt: computeIntervalEditNextSyncAt(
                            updated,
                            rescheduleInterval,
                        ),
                    },
                });
                return this.converter.fromPrismaModelToEntity(rescheduled);
            }

            return this.converter.fromPrismaModelToEntity(updated);
        };

        return rescheduleInterval === undefined ? update() : this.prisma.withTransaction(update);
    }

    public async findByCriteria(
        dto: Partial<Omit<SubscriptionTemplateEntity, 'tags'>>,
    ): Promise<SubscriptionTemplateEntity[]> {
        const model = this.converter.fromEntityToPrismaModel(dto as SubscriptionTemplateEntity);
        /* eslint-disable @typescript-eslint/no-unused-vars */
        const { tags, ...rest } = model;
        const list = await this.prisma.tx.subscriptionTemplate.findMany({
            where: {
                ...rest,
                templateJson: model.templateJson
                    ? { equals: model.templateJson as Prisma.InputJsonValue }
                    : undefined,
            },
        });
        return this.converter.fromPrismaModelsToEntities(list);
    }

    public async findFirst(): Promise<null | SubscriptionTemplateEntity> {
        const result = await this.prisma.tx.subscriptionTemplate.findFirst();
        if (!result) {
            return null;
        }
        return this.converter.fromPrismaModelToEntity(result);
    }

    public async findFirstByTemplateType(
        templateType: TSubscriptionTemplateType,
    ): Promise<null | SubscriptionTemplateEntity> {
        const result = await this.prisma.tx.subscriptionTemplate.findFirst({
            where: {
                templateType,
            },
        });
        if (!result) {
            return null;
        }
        return this.converter.fromPrismaModelToEntity(result);
    }

    public async deleteAdminIfUnchanged(
        uuid: string,
        expectedAdminRevision: number,
    ): Promise<string[] | null> {
        return this.prisma.withTransaction(async () => {
            // Lock the parent so no new squad links can pass their foreign-key check
            // between collecting affected cache keys and cascading the delete.
            const rows = await this.prisma.tx.$queryRaw<{ uuid: string }[]>`
                SELECT uuid FROM subscription_templates
                WHERE uuid = ${uuid}::uuid AND admin_revision = ${expectedAdminRevision}
                FOR UPDATE
            `;
            if (!rows.length) return null;

            const externalSquadUuids = await this.findExternalSquadUuidsByTemplateUuid(uuid);
            await this.prisma.tx.subscriptionTemplate.delete({ where: { uuid } });
            return externalSquadUuids;
        });
    }

    public async getAllTemplates(
        withContent: boolean = true,
    ): Promise<SubscriptionTemplateEntity[]> {
        const result = await this.prisma.tx.subscriptionTemplate.findMany({
            select: {
                viewPosition: true,
                name: true,
                templateType: true,
                uuid: true,
                tags: true,
                remoteUrl: true,
                remoteUpdateIntervalMinutes: true,
                remoteStatus: true,
                remoteLastCheckedAt: true,
                remoteLastSyncedAt: true,
                remoteLastContentUpdatedAt: true,
                remoteNextSyncAt: true,
                remoteLastError: true,
                ...(withContent
                    ? {
                          templateYaml: true,
                          templateJson: true,
                      }
                    : {}),
            },
            orderBy: {
                viewPosition: 'asc',
            },
        });
        return result.map((item) => new SubscriptionTemplateEntity(item));
    }

    public async findDueRemoteTemplates(
        now: Date,
        limit: number,
        staleSyncingBefore: Date,
    ): Promise<SubscriptionTemplateEntity[]> {
        const result = await this.prisma.tx.subscriptionTemplate.findMany({
            where: {
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                remoteUrl: { not: null },
                OR: [
                    {
                        remoteNextSyncAt: { lte: now },
                        OR: [
                            { remoteStatus: null },
                            { NOT: { remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING } },
                        ],
                    },
                    {
                        remoteNextSyncAt: null,
                        OR: [
                            { remoteStatus: null },
                            { NOT: { remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING } },
                        ],
                    },
                    {
                        remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING,
                        OR: [
                            { remoteLastCheckedAt: null },
                            { remoteLastCheckedAt: { lte: staleSyncingBefore } },
                        ],
                    },
                ],
            },
            orderBy: [{ remoteNextSyncAt: 'asc' }, { updatedAt: 'asc' }],
            take: limit,
        });

        return this.converter.fromPrismaModelsToEntities(result);
    }

    public async updateRemoteSyncStateIfUnchanged(
        params: UpdateRemoteSyncStateCasParams,
    ): Promise<{ updated: boolean; template: SubscriptionTemplateEntity | null }> {
        const update = async (data: Prisma.SubscriptionTemplateUpdateManyMutationInput) => {
            const [updated] = await this.prisma.tx.subscriptionTemplate.updateManyAndReturn({
                where: {
                    ...params.extraWhere,
                    uuid: params.uuid,
                    remoteUrl: params.expectedRemoteUrl,
                    remoteRevision: params.expectedRevision,
                },
                data,
            });
            return updated
                ? { updated: true, template: this.converter.fromPrismaModelToEntity(updated) }
                : { updated: false, template: null };
        };

        const nextSyncAt = params.nextSyncAt;
        if (!nextSyncAt) return update(params.data);

        // Fetching and validation are already finished. Serialize the schedule calculation
        // with interval edits while preserving the original URL, revision and claim predicates.
        return this.prisma.withTransaction(async () => {
            const [row] = await this.prisma.tx.$queryRaw<{ interval: number | null }[]>`
                SELECT remote_update_interval_minutes AS interval
                FROM subscription_templates
                WHERE uuid = ${params.uuid}::uuid
                FOR UPDATE
            `;
            if (!row) return { updated: false, template: null };

            return update({
                ...params.data,
                remoteNextSyncAt: nextSyncAt(
                    row.interval ?? REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.DEFAULT,
                ),
            });
        });
    }

    public async findExternalSquadUuidsByTemplateUuid(templateUuid: string): Promise<string[]> {
        const links = await this.prisma.tx.externalSquadsTemplates.findMany({
            where: { templateUuid },
            select: { externalSquadUuid: true },
        });
        return links.map((link) => link.externalSquadUuid);
    }

    public async getTemplateByNameAndTypeOrGetDefault(
        name: string,
        type: TSubscriptionTemplateType,
    ): Promise<null | SubscriptionTemplateEntity> {
        let result = null;

        result = await this.prisma.tx.subscriptionTemplate.findFirst({
            where: {
                name,
                templateType: type,
            },
        });

        if (result) {
            return this.converter.fromPrismaModelToEntity(result);
        }

        result = await this.prisma.tx.subscriptionTemplate.findFirst({
            where: {
                name: 'Default',
                templateType: type,
            },
        });
        if (result) {
            return this.converter.fromPrismaModelToEntity(result);
        }

        return null;
    }

    public async reorderMany(
        dto: {
            uuid: string;
            viewPosition: number;
        }[],
    ): Promise<boolean> {
        if (dto.length === 0) return true;

        const v = values(
            dto.map(({ uuid, viewPosition }) => ({
                uuid: sql<string>`${uuid}::uuid`,
                viewPosition: sql<number>`${viewPosition}::int`,
            })),
            'v',
        );

        await this.qb.kysely
            .updateTable('subscriptionTemplates')
            .from(v)
            .set((eb) => ({ viewPosition: eb.ref('v.viewPosition') }))
            .whereRef('subscriptionTemplates.uuid', '=', 'v.uuid')
            .execute();

        await this.prisma.tx
            .$executeRaw`SELECT setval('subscription_templates_view_position_seq', (SELECT MAX(view_position) FROM subscription_templates) + 1)`;

        return true;
    }

    public async findAllTags(): Promise<string[]> {
        const result = await this.qb.kysely
            .selectFrom('subscriptionTemplates')
            .select(sql<string>`unnest(tags)`.as('tag'))
            .distinct()
            .where('tags', 'is not', null)
            .orderBy('tag')
            .execute();

        return result.map((value) => value.tag);
    }

    public async setTags(uuid: string, tags: string[]): Promise<string[]> {
        const result = await this.prisma.tx.subscriptionTemplate.update({
            where: { uuid },
            data: { tags },
            select: { tags: true },
        });

        return result.tags;
    }
}
