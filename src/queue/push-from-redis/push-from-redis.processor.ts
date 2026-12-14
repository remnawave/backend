import { InjectRedis } from '@songkeys/nestjs-redis';
import { Job } from 'bullmq';
import Redis from 'ioredis';

import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, OnApplicationBootstrap } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';

import { TypedConfigService } from '@common/config/app-config';
import { EXPORT_TO_STREAM_KEYS } from '@libs/contracts/constants';

import { BulkUpsertUserHistoryEntryCommand } from '@modules/nodes-user-usage-history/commands/bulk-upsert-user-history-entry';
import { NodesUserUsageHistoryEntity } from '@modules/nodes-user-usage-history/entities';

import { QUEUES_NAMES } from '../queue.enum';
import { PushFromRedisJobNames } from './enums';
import { IRecordUserUsageFromRedisPayload } from './interfaces';
import { UsageHistoryBuffer } from './usage-history-buffer';

@Processor(QUEUES_NAMES.PUSH_TO_DB, {
    concurrency: 10,
    limiter: {
        max: 3,
        duration: 500,
    },
})
export class PushFromRedisQueueProcessor extends WorkerHost implements OnApplicationBootstrap {
    private readonly logger = new Logger(PushFromRedisQueueProcessor.name);
    private readonly disableUserUsageRecords: boolean;
    private readonly exportToStreamEnabled: boolean;
    private readonly exportToStreamMaxLen: number;

    constructor(
        private readonly commandBus: CommandBus,
        @InjectRedis() private readonly redis: Redis,
        private readonly configService: TypedConfigService,
    ) {
        super();

        this.disableUserUsageRecords = this.configService.getOrThrow(
            'SERVICE_DISABLE_USER_USAGE_RECORDS',
        );
        this.exportToStreamEnabled = this.configService.getOrThrow('EXPORT_TO_STREAM_ENABLED');
        this.exportToStreamMaxLen = this.configService.getOrThrow('EXPORT_TO_STREAM_MAXLEN');
    }

    onApplicationBootstrap() {
        if (this.disableUserUsageRecords) {
            this.logger.warn(
                'SERVICE_DISABLE_USER_USAGE_RECORDS is enabled, user usage records will not be recorded.',
            );
        } else {
            this.logger.log('User usage records will be recorded to the database.');
        }

        if (this.exportToStreamEnabled) {
            this.logger.log(
                `[STREAM] key "${EXPORT_TO_STREAM_KEYS.PREFIX}${EXPORT_TO_STREAM_KEYS.USER_USAGE}", maxlen ~${this.exportToStreamMaxLen}.`,
            );
        }
    }

    async process(job: Job) {
        switch (job.name) {
            case PushFromRedisJobNames.recordUserUsage:
                return await this.handleRecordUserUsageJob(job);
            default:
                this.logger.warn(`Job "${job.name}" is not handled.`);
                break;
        }
    }

    private async handleRecordUserUsageJob(job: Job<IRecordUserUsageFromRedisPayload>) {
        const { redisKey } = job.data;
        if (this.disableUserUsageRecords && !this.exportToStreamEnabled) return;

        const nodeId = BigInt(redisKey.split(':')[1]);
        const buffer = new UsageHistoryBuffer(this.redis, redisKey);
        let allowNew = true;
        while (true) {
            const batch = await buffer.claim(allowNew);
            if (!batch) return;
            if (batch.started) allowNew = false;

            if (!this.disableUserUsageRecords) {
                const entries = batch.users.map(
                    (user, i) =>
                        new NodesUserUsageHistoryEntity({
                            nodeId,
                            userId: BigInt(user),
                            totalBytes: BigInt(batch.bytes[i]),
                        }),
                );
                await this.commandBus.execute(
                    new BulkUpsertUserHistoryEntryCommand(entries, batch.id, batch.date),
                );
            }

            const records = this.exportToStreamEnabled
                ? batch.users.map((user, i) => `${user}:${batch.bytes[i]}`).join(';')
                : undefined;
            const acknowledged = await buffer.acknowledge(
                batch.id,
                nodeId,
                this.exportToStreamMaxLen,
                records,
            );
            if (!acknowledged) return;
        }
    }
}
