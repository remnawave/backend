import { Prisma } from '@prisma/client';

import { NodesUserUsageHistoryEntity } from '@modules/nodes-user-usage-history/entities';

export class BulkUpsertHistoryEntryBuilder {
    public query: Prisma.Sql;

    constructor(
        usageHistoryList: NodesUserUsageHistoryEntity[],
        batchId: string,
        usageDate: string,
    ) {
        this.query = this.getQuery(usageHistoryList, batchId, usageDate);
        return this;
    }

    private getQuery(
        usageHistoryList: NodesUserUsageHistoryEntity[],
        batchId: string,
        usageDate: string,
    ): Prisma.Sql {
        const sorted = [...usageHistoryList].sort((a, b) =>
            a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0,
        );
        const values = Prisma.join(
            sorted.map((h) => Prisma.sql`(${h.nodeId}, ${h.userId}, ${h.totalBytes})`),
        );

        // A replay produces no claimed row, so the additive upsert receives no input.
        // Prune a bounded number of receipts older than the seven-day snapshot TTL.
        return Prisma.sql`
            WITH claimed AS (
                INSERT INTO nodes_user_usage_batches (id)
                VALUES (${batchId}::uuid)
                ON CONFLICT DO NOTHING
                RETURNING id
            ), expired AS (
                DELETE FROM nodes_user_usage_batches
                WHERE id IN (
                    SELECT id FROM nodes_user_usage_batches
                    WHERE created_at < NOW() - INTERVAL '8 days'
                    ORDER BY created_at
                    LIMIT 100
                    FOR UPDATE SKIP LOCKED
                )
            )
            INSERT INTO nodes_user_usage_history (
                node_id,
                user_id,
                total_bytes,
                created_at,
                updated_at
            )
            SELECT
                v.node_id,
                v.user_id,
                v.total_bytes,
                ${usageDate}::date,
                NOW()
            FROM (
                VALUES ${values}
            ) AS v(node_id, user_id, total_bytes)
            CROSS JOIN claimed
            WHERE EXISTS (SELECT 1 FROM nodes WHERE id = v.node_id)
            AND EXISTS (SELECT 1 FROM users WHERE id = v.user_id)
            ON CONFLICT ON CONSTRAINT nodes_user_usage_history_pkey
            DO UPDATE SET
                total_bytes = nodes_user_usage_history.total_bytes + EXCLUDED.total_bytes,
                updated_at  = EXCLUDED.updated_at
        `;
    }
}
