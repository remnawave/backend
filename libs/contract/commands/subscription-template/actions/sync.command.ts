import { z } from 'zod';

import { REST_API, SUBSCRIPTION_TEMPLATE_ROUTES } from '../../../api';
import { getEndpointDetails } from '../../../constants';
import { SubscriptionTemplateSchema } from '../../../models';

export namespace SyncSubscriptionTemplateCommand {
    export const url = REST_API.SUBSCRIPTION_TEMPLATE.ACTIONS.SYNC;
    export const TSQ_url = url(':uuid');

    export const endpointDetails = getEndpointDetails(
        SUBSCRIPTION_TEMPLATE_ROUTES.ACTIONS.SYNC(':uuid'),
        'post',
        'Synchronize remote subscription template immediately',
        { scope: 'sync', kind: 'write' },
    );

    export const RequestParamSchema = z.object({
        uuid: z.uuid(),
    });

    export const ResponseSchema = z.object({
        response: SubscriptionTemplateSchema,
    });

    export type RequestParam = z.infer<typeof RequestParamSchema>;
    export type Response = z.infer<typeof ResponseSchema>;
}
