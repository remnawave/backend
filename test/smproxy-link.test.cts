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

import { optionalSmproxyImportLink } from '../src/common/helpers/smproxy-link.js';
import { SubscriptionRawResponse } from '../src/modules/subscription/models/subscription-raw.response.model.js';

test('optional encoding cannot break existing response; wrapping encrypts once', () => {
    const make = (url:string) => ({isFound:true,user:{} as any,links:['unchanged'],ssConfLinks:{},subscriptionUrl:url});
    for (const url of ['https://user:pass@example.com/sub','https://example.com/'+'x'.repeat(8192),'/relative','https://[bad']) {
        const response = new SubscriptionRawResponse(make(url), 'crypt2');
        assert.equal(response.smproxyUrl, undefined);
        assert.equal(response.subscriptionUrl, url);
        assert.deepEqual(response.links, ['unchanged']);
    }
    const plain = new SubscriptionRawResponse(make('https://example.com/sub'));
    assert.equal(plain.smproxyUrl, undefined);
    const encrypted = new SubscriptionRawResponse(plain, 'crypt2');
    assert.match(encrypted.smproxyUrl!, /^smproxy:\/\/crypt2\//);
    const crypto = require('node:crypto');
    const originalEncrypt = crypto.publicEncrypt;
    crypto.publicEncrypt = () => { throw new Error('fixture crypto failure'); };
    try {
        assert.equal(new SubscriptionRawResponse(encrypted).smproxyUrl, encrypted.smproxyUrl);
        assert.equal(new SubscriptionRawResponse(encrypted, 'crypt2').smproxyUrl, encrypted.smproxyUrl);
        assert.equal(new SubscriptionRawResponse(encrypted, 'none').smproxyUrl, 'smproxy://add/https://example.com/sub');
        const failed = new SubscriptionRawResponse(make('https://example.com/another'), 'crypt2');
        assert.equal(failed.smproxyUrl, undefined);
        assert.equal(failed.subscriptionUrl, 'https://example.com/another');
        encrypted.subscriptionUrl = 'https://example.com/changed';
        assert.equal(new SubscriptionRawResponse(encrypted, 'crypt2').smproxyUrl, undefined);
    } finally { crypto.publicEncrypt = originalEncrypt; }
    assert.equal(optionalSmproxyImportLink('https://user:pass@example.com/sub', 'crypt2'), undefined);
});

import { GetSubscriptionsCommand } from '../libs/contract/commands/subscriptions/get-subscriptions.command.js';
import { SubscriptionInfoSchema } from '../libs/contract/models/subscription-info.schema.js';
test('individual and list contracts retain optional import URL', () => {
    const user = {shortUuid:'test',daysLeft:1,trafficUsed:'0',trafficLimit:'1 GB',lifetimeTrafficUsed:'0',trafficUsedBytes:'0',trafficLimitBytes:'100',lifetimeTrafficUsedBytes:'0',username:'test',expiresAt:'2030-01-01T00:00:00.000Z',isActive:true,userStatus:'ACTIVE',trafficLimitStrategy:'NO_RESET'};
    const data = {isFound:true,user,links:[],ssConfLinks:{},subscriptionUrl:'https://example.com/sub',smproxyUrl:'smproxy://add/https://example.com/sub'};
    assert.equal(SubscriptionInfoSchema.parse(data).smproxyUrl,data.smproxyUrl);
    assert.equal(GetSubscriptionsCommand.ResponseSchema.parse({response:{subscriptions:[data],total:1}}).response.subscriptions[0].smproxyUrl,data.smproxyUrl);
    const {smproxyUrl,...without}=data;
    assert.equal(SubscriptionInfoSchema.parse(without).smproxyUrl,undefined);
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ResponseRuleSchema } from '../libs/contract/models/response-rules/response-rule.schema.js';
test('ready native response rule matches the actual panel schema and retains its headers', () => {
    const source = JSON.parse(readFileSync(resolve(__dirname, '../docs/smproxy-response-rule.json'), 'utf8'));
    const rule = ResponseRuleSchema.parse(source);
    assert.deepEqual(rule.conditions, [{headerName:'user-agent',operator:'STARTS_WITH',value:'SMProxy/',caseSensitive:false}]);
    assert.deepEqual(rule.responseModifications.headers, source.responseModifications.headers);
    assert.equal(rule.responseModifications.headers.find(h => h.key === 's-hide-protocol')?.value, '0');
});
