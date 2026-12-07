import { REST_API } from '../../api';
import { getEndpointDetails } from '../../constants';
import { CreateSnippetCommand } from './create-snippet.command';
import { DeleteSnippetCommand } from './delete-snippet.command';
import { GetSnippetsCommand } from './get-snippets.command';
import { UpdateSnippetCommand } from './update-snippet.command';

const url = REST_API.CLIENT_XRAY_SNIPPETS;

export const GetClientXraySnippetsCommand = {
    ...GetSnippetsCommand,
    url,
    TSQ_url: url,
    endpointDetails: getEndpointDetails('', 'get', 'List client Xray snippets', {
        scope: 'list',
        kind: 'read',
    }),
};

export const CreateClientXraySnippetCommand = {
    ...CreateSnippetCommand,
    url,
    TSQ_url: url,
    endpointDetails: getEndpointDetails('', 'post', 'Create client Xray snippet', {
        scope: 'create',
        kind: 'write',
    }),
};

export const UpdateClientXraySnippetCommand = {
    ...UpdateSnippetCommand,
    url,
    TSQ_url: url,
    endpointDetails: getEndpointDetails('', 'patch', 'Update client Xray snippet', {
        scope: 'update',
        kind: 'write',
    }),
};

export const DeleteClientXraySnippetCommand = {
    ...DeleteSnippetCommand,
    url,
    TSQ_url: url,
    endpointDetails: getEndpointDetails('', 'delete', 'Delete client Xray snippet', {
        scope: 'delete',
        kind: 'write',
    }),
};
