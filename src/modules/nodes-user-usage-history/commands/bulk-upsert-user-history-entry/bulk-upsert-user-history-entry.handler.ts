import { CommandHandler, ICommandHandler } from '@nestjs/cqrs';

import { NodesUserUsageHistoryRepository } from '../../repositories/nodes-user-usage-history.repository';
import { BulkUpsertUserHistoryEntryCommand } from './bulk-upsert-user-history-entry.command';

@CommandHandler(BulkUpsertUserHistoryEntryCommand)
export class BulkUpsertUserHistoryEntryHandler implements ICommandHandler<BulkUpsertUserHistoryEntryCommand> {
    constructor(
        private readonly nodesUserUsageHistoryRepository: NodesUserUsageHistoryRepository,
    ) {}

    async execute(command: BulkUpsertUserHistoryEntryCommand) {
        await this.nodesUserUsageHistoryRepository.bulkUpsertUsageHistory(
            command.userUsageHistoryList,
            command.batchId,
            command.usageDate,
        );
    }
}
