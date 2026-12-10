const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, privateDecrypt, constants, createDecipheriv, createHash, createPublicKey } = require('node:crypto');
import { createSmproxyLink, selectSmproxyImportLink, SMPROXY_PUBLIC_KEY } from '../src/common/helpers/smproxy-link.js';
import { isExtendedClient, isJsonSubscriptionFallbackSupported } from '../src/modules/subscription-template/constants/extended-clients.js';

test('crypt2 round trip, fresh randomness, authentication and public key identity', () => {
    const {publicKey, privateKey} = generateKeyPairSync('rsa', {modulusLength:3072});
    const pem = publicKey.export({type:'spki',format:'pem'}).toString();
    const url = 'https://example.com/sub/token?name=тест&x=%2F#fragment';
    const link = createSmproxyLink(url,pem);
    assert.notEqual(link,createSmproxyLink(url,pem));
    const data = Buffer.from(link.slice('smproxy://crypt2/'.length),'base64url');
    const key = privateDecrypt({key:privateKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},data.subarray(8,392));
    const decrypt = (bytes:Buffer) => {
        const cipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(392,404));
        cipher.setAAD(Buffer.from('SMProxy crypt2'));cipher.setAuthTag(bytes.subarray(-16));
        return Buffer.concat([cipher.update(bytes.subarray(404,-16)),cipher.final()]).toString();
    };
    assert.equal(decrypt(data),url);data[data.length-1]^=1;assert.throws(()=>decrypt(data));
    assert.equal(createHash('sha256').update(createPublicKey(SMPROXY_PUBLIC_KEY).export({type:'spki',format:'der'})).digest('hex').slice(0,16),'b9e3c20a4eaedb4d');
});
test('URL validation and honest UA without forcing Xray JSON', () => {
    for (const url of ['file:///tmp/x','https://user:pass@example.com/sub','/sub/token','https://example.com/\n','https://example.com/'+'x'.repeat(8192)]) assert.throws(()=>createSmproxyLink(url));
    for (const ua of ['SMProxy/3.0.10/656-Android','smproxy/2.0.76/428-Windows']) assert(isExtendedClient(ua));
    assert(!isExtendedClient('OtherSMProxy/1'));assert(!isJsonSubscriptionFallbackSupported('SMProxy/3.0.10/656-Android'));
});

test('encryption is opt-in and invalid choices never downgrade', () => {
    const url = 'https://example.com/sub/token?x=%2F#fragment';
    assert.equal(selectSmproxyImportLink(url), 'smproxy://add/' + url);
    assert.equal(selectSmproxyImportLink(url, 'none'), 'smproxy://add/' + url);
    assert.match(selectSmproxyImportLink(url, 'crypt2'), /^smproxy:\/\/crypt2\//);
    assert.throws(() => selectSmproxyImportLink(url, 'crypt1'));
});
