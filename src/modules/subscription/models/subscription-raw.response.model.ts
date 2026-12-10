import { optionalSmproxyImportLink } from '@common/helpers/smproxy-link';
import type { TResetPeriods, TUsersStatus } from '@libs/contracts/constants';

const imports = new WeakMap<object, { source: string; encryption: string; link: string | undefined }>();

export class SubscriptionRawResponse {
    public isFound: boolean;
    public user: {
        daysLeft: number;
        expiresAt: Date;
        isActive: boolean;
        shortUuid: string;
        trafficLimit: string;
        trafficUsed: string;
        lifetimeTrafficUsed: string;
        trafficLimitBytes: string;
        trafficUsedBytes: string;
        lifetimeTrafficUsedBytes: string;
        username: string;
        userStatus: TUsersStatus;
        trafficLimitStrategy: TResetPeriods;
    };
    public links: string[];
    public ssConfLinks: Record<string, string>;
    public subscriptionUrl: string;
    public smproxyUrl?: string;

    constructor(data: SubscriptionRawResponse, smproxyEncryption?: string) {
        this.isFound = data.isFound;
        this.user = data.user;
        this.links = data.links || [];
        this.ssConfLinks = data.ssConfLinks || {};
        this.subscriptionUrl = data.subscriptionUrl;
        const cached = imports.get(data);
        if (smproxyEncryption === undefined) {
            // DTO/service wrapping is side-effect free: no implicit encryption.
            if (!cached || cached.source === data.subscriptionUrl) this.smproxyUrl = data.smproxyUrl;
            if (cached && cached.source === data.subscriptionUrl) imports.set(this, cached);
        } else if (cached && cached.source === data.subscriptionUrl && cached.encryption === smproxyEncryption) {
            this.smproxyUrl = cached.link;
            imports.set(this, cached);
        } else {
            this.smproxyUrl = optionalSmproxyImportLink(data.subscriptionUrl, smproxyEncryption);
            imports.set(this, { source: data.subscriptionUrl, encryption: smproxyEncryption, link: this.smproxyUrl });
        }
    }
}
