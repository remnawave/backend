import { constants, createHash, createPublicKey, publicEncrypt, randomBytes, createCipheriv } from 'node:crypto';

// Public encryption key only. crypt2 is link obfuscation, not a provider signature.
export const SMPROXY_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA0er4HtHHZXM0LV3XUyoi
26NdshuR/ypxRQpFGpwBXI6l4VWr6Leln+VG16OH1FaHLNhrSX3bPTlEi0ZsLiH1
D3WQsi7pFJsYl3/zBXHo/ExEfbJDcHWL+iW/xw2W5vCfAikKH0Rcikc4UpwE0Isp
v7PiAMHsBEBz6ymFIW8XGeWEJk/m9y3ve+TalimHXukQSiR9TrdRCHaoihi+PvxS
QZt0CVmiaLye3kEeZ0cP6SP8DQVA3FOLmrhv9Q9zoEn9w2bMFsZlpSQ4+sO9ekFJ
yv9lTc5vXATlNqrWw+yPlJFK9x6mRslVwfG8w6KfsEts2ywRgGifX/aWjGYBZ02K
6anJIAnr9EfXe/lzN5+mRfWGeR8cPO8tXB3RGrvpFfsL8v//xGoYAr38m93CIDIT
UQd3LvFgTo9xh1PAaSpQAziZZznPADqhH0SvYNbnWumbpGdk/yZjvxSsZfriavf3
4qIgAxdLrdXVp98f7cXiRR95bhoCPRyS+QaRZAP/pGlbAgMBAAE=
-----END PUBLIC KEY-----`;

export function createSmproxyLink(url: string, publicPem = SMPROXY_PUBLIC_KEY): string {
    if (typeof url !== 'string' || Buffer.byteLength(url, 'utf8') > 8192 || /[\x00-\x20\x7f]/.test(url)) {
        throw new Error('Invalid subscription URL');
    }
    const parsed = new URL(url);
    if (!['https:', 'http:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) {
        throw new Error('An absolute HTTP(S) subscription URL is required');
    }
    const publicKey = createPublicKey(publicPem);
    if (publicKey.asymmetricKeyType !== 'rsa' || publicKey.asymmetricKeyDetails?.modulusLength !== 3072) {
        throw new Error('crypt2 requires RSA-3072');
    }
    const spki = publicKey.export({ type: 'spki', format: 'der' });
    const kid = createHash('sha256').update(spki).digest().subarray(0, 8);
    const key = randomBytes(32);
    const nonce = randomBytes(12);
    const wrapped = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from('SMProxy crypt2', 'ascii'));
    const body = Buffer.concat([cipher.update(url, 'utf8'), cipher.final()]);
    return 'smproxy://crypt2/' + Buffer.concat([kid, wrapped, nonce, body, cipher.getAuthTag()]).toString('base64url');
}

// Encryption is opt-in. Reject unknown choices rather than silently downgrade.
export function selectSmproxyImportLink(url: string, encryption: string = 'none'): string {
    if (encryption !== 'none' && encryption !== 'crypt2') {
        throw new Error('Unsupported SMProxy import encryption');
    }
    if (encryption === 'crypt2') return createSmproxyLink(url);
    return 'smproxy://add/' + url;
}

// Import URLs are optional metadata: an unsupported URL or encoder failure must
// never break the original subscription response. Never fall back to plaintext
// when the caller explicitly requested crypt2.
export function optionalSmproxyImportLink(url: string, encryption: string): string | undefined {
    if (encryption !== 'none' && encryption !== 'crypt2') {
        throw new Error('Unsupported SMProxy import encryption');
    }
    try {
        if (typeof url !== 'string' || Buffer.byteLength(url, 'utf8') > 8192 || /[\x00-\x20\x7f]/.test(url)) return undefined;
        const parsed = new URL(url);
        if (!['https:', 'http:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password) return undefined;
        return selectSmproxyImportLink(url, encryption);
    } catch {
        return undefined;
    }
}
