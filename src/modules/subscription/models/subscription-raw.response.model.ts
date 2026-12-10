import { selectSmproxyImportLink } from '@common/helpers/smproxy-link';
import { TResetPeriods, TUsersStatus } from '@libs/contracts/constants';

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

    constructor(data: SubscriptionRawResponse, smproxyEncryption: string = 'none') {
        this.isFound = data.isFound;
        this.user = data.user;
        this.links = data.links || [];
        this.ssConfLinks = data.ssConfLinks || {};
        this.subscriptionUrl = data.subscriptionUrl;
        if (/^https?:\/\//.test(data.subscriptionUrl)) {
            this.smproxyUrl = selectSmproxyImportLink(data.subscriptionUrl, smproxyEncryption);
        }
    }
}
