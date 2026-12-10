import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { RemoteTemplateSyncService } from '@modules/subscription-template/remote';

import { JOBS_INTERVALS } from '../../intervals';

@Injectable()
export class SyncRemoteTemplatesTask {
    private static readonly CRON_NAME = 'syncRemoteTemplates';
    private readonly logger = new Logger(SyncRemoteTemplatesTask.name);

    constructor(private readonly remoteTemplateSyncService: RemoteTemplateSyncService) {}

    @Cron(JOBS_INTERVALS.SYNC_REMOTE_TEMPLATES, {
        name: SyncRemoteTemplatesTask.CRON_NAME,
        waitForCompletion: true,
    })
    async handleCron(): Promise<void> {
        try {
            const summary = await this.remoteTemplateSyncService.syncDueTemplates({
                batchSize: 20,
                concurrency: 3,
            });

            if (summary.processed > 0) {
                this.logger.log(
                    `Remote template sync cycle finished: processed=${summary.processed}, succeeded=${summary.succeeded}, failed=${summary.failed}, skipped=${summary.skipped}`,
                );
            }
        } catch (error) {
            this.logger.error(error);
        }
    }
}
