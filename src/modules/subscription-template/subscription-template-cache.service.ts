import { Injectable, Logger } from '@nestjs/common';

import { RawCacheService } from '@common/raw-cache';
import {
    CACHE_KEYS,
    SUBSCRIPTION_TEMPLATE_TYPE,
    TSubscriptionTemplateType,
} from '@libs/contracts/constants';

const DEFAULT_TEMPLATE_NAME = 'Default';
const CACHE_INVALIDATION_MAX_ATTEMPTS = 3;
const CACHE_INVALIDATION_RETRY_DELAY_MS = 100;
const CACHE_OPERATION_TIMEOUT_MS = 2_000;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('Redis cache operation timed out'));
                }, timeoutMs);
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

@Injectable()
export class SubscriptionTemplateCacheService {
    private readonly logger = new Logger(SubscriptionTemplateCacheService.name);

    constructor(private readonly rawCacheService: RawCacheService) {}

    public async invalidateTemplateCaches(params: {
        uuid: string;
        templateType: TSubscriptionTemplateType;
        names: Array<string | null | undefined>;
        externalSquadUuids?: string[];
    }): Promise<boolean> {
        const keys = new Set<string>();

        for (const rawName of params.names) {
            const name = rawName?.trim() || DEFAULT_TEMPLATE_NAME;
            keys.add(CACHE_KEYS.SUBSCRIPTION_TEMPLATE(name, params.templateType));
        }

        if (params.templateType === SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON) {
            keys.add(CACHE_KEYS.XRAY_JSON_TEMPLATE(params.uuid));
        }

        for (const squadUuid of params.externalSquadUuids ?? []) {
            keys.add(CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME(squadUuid, params.templateType));
        }

        const keyList = [...keys];
        if (keyList.length === 0) {
            return true;
        }

        for (let attempt = 1; attempt <= CACHE_INVALIDATION_MAX_ATTEMPTS; attempt += 1) {
            try {
                await withTimeout(
                    Promise.all(keyList.map((key) => this.rawCacheService.del(key))),
                    CACHE_OPERATION_TIMEOUT_MS,
                );
                return true;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (attempt < CACHE_INVALIDATION_MAX_ATTEMPTS) {
                    this.logger.warn(
                        `Cache invalidation attempt ${attempt} failed for template ${params.uuid}: ${message}`,
                    );
                    await new Promise((resolve) =>
                        setTimeout(resolve, CACHE_INVALIDATION_RETRY_DELAY_MS * attempt),
                    );
                } else {
                    this.logger.error(
                        `Failed to invalidate caches for template ${params.uuid} after ${CACHE_INVALIDATION_MAX_ATTEMPTS} attempts: ${message}`,
                    );
                }
            }
        }

        return false;
    }
}
