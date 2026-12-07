export const SNIPPETS_CONTROLLER = 'snippets' as const;
export const CLIENT_XRAY_SNIPPETS_CONTROLLER = 'client-xray-snippets' as const;

const ACTIONS_ROUTE = 'actions' as const;

export const SNIPPETS_ROUTES = {
    GET: '', // Get list of all snippets // get
    CREATE: '', // Create new snippet // post
    UPDATE: '', // Update snippet by name // patch
    DELETE: '', // Delete snippet by name // delete

    ACTIONS: {
        SYNC: `${ACTIONS_ROUTE}/sync`, // post
    },
} as const;
