export const REMOTE_TEMPLATE_SYNC_STATUS = {
    PENDING: 'PENDING',
    SYNCING: 'SYNCING',
    SYNCHRONIZED: 'SYNCHRONIZED',
    FAILED: 'FAILED',
} as const;

export type TRemoteTemplateSyncStatus =
    (typeof REMOTE_TEMPLATE_SYNC_STATUS)[keyof typeof REMOTE_TEMPLATE_SYNC_STATUS];

export const REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES = {
    MIN: 15,
    MAX: 1440,
    DEFAULT: 360,
    PRESETS: [15, 60, 360, 720, 1440] as const,
} as const;
