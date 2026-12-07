import { z } from 'zod';

import { REST_API } from '../../api';
import { getEndpointDetails } from '../../constants';
import { SnippetsSchema } from '../../models';
import { CreateSnippetCommand } from './create-snippet.command';
import { DeleteSnippetCommand } from './delete-snippet.command';
import { GetSnippetsCommand } from './get-snippets.command';
import { UpdateSnippetCommand } from './update-snippet.command';

const ClientXraySnippetResponseSchema = z.object({ response: SnippetsSchema });

export namespace GetClientXraySnippetsCommand {
    export const url = REST_API.CLIENT_XRAY_SNIPPETS;
    export const TSQ_url = url;
    export const endpointDetails = getEndpointDetails('', 'get', 'List client Xray snippets', {
        scope: 'list',
        kind: 'read',
    });

    export const ResponseSchema = GetSnippetsCommand.ResponseSchema;
    export type Response = z.infer<typeof ResponseSchema>;
}

export namespace CreateClientXraySnippetCommand {
    export const url = REST_API.CLIENT_XRAY_SNIPPETS;
    export const TSQ_url = url;
    export const endpointDetails = getEndpointDetails('', 'post', 'Create client Xray snippet', {
        scope: 'create',
        kind: 'write',
    });

    export const RequestBodySchema = CreateSnippetCommand.RequestBodySchema;
    export const ResponseSchema = ClientXraySnippetResponseSchema;
    export type RequestBody = z.infer<typeof RequestBodySchema>;
    export type Response = z.infer<typeof ResponseSchema>;
}

export namespace UpdateClientXraySnippetCommand {
    export const url = REST_API.CLIENT_XRAY_SNIPPETS;
    export const TSQ_url = url;
    export const endpointDetails = getEndpointDetails('', 'patch', 'Update client Xray snippet', {
        scope: 'update',
        kind: 'write',
    });

    export const RequestBodySchema = UpdateSnippetCommand.RequestBodySchema;
    export const ResponseSchema = ClientXraySnippetResponseSchema;
    export type RequestBody = z.infer<typeof RequestBodySchema>;
    export type Response = z.infer<typeof ResponseSchema>;
}

export namespace DeleteClientXraySnippetCommand {
    export const url = REST_API.CLIENT_XRAY_SNIPPETS;
    export const TSQ_url = url;
    export const endpointDetails = getEndpointDetails('', 'delete', 'Delete client Xray snippet', {
        scope: 'delete',
        kind: 'write',
    });

    export const RequestBodySchema = DeleteSnippetCommand.RequestBodySchema;
    export type RequestBody = z.infer<typeof RequestBodySchema>;
}
