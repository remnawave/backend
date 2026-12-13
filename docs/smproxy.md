# SMProxy native metadata and opt-in crypt2 imports

SMProxy keeps its own `SMProxy/version/build-platform` User-Agent. No impersonation
or silent User-Agent retries are needed. Keep normal subscription responses and
metadata headers unchanged. Existing administrator response rules still apply.
Do not force an Xray JSON template on a mixed-protocol link list: it can omit
AnyTLS/TUIC not represented by that generator. This change does not add server
protocol support that is absent from the panel/core itself.

The new optional `smproxyUrl` field defaults to the plain `smproxy://add/…` import URL.
Encryption is opt-in: select `crypt2` explicitly. Use it for an import button, clipboard and QR content.
Relative panel URLs do not produce this field; configure the public HTTP(S) base
URL. Marzban's HTML page also generates an absolute import URL from its existing
public subscription request. Never send a user's subscription URL to an external
encryption API, and do not cache/log the encrypted link as if it were public.

The encoder uses the published RSA-3072 public key (key ID b9e3c20a4eaedb4d),
RSA-OAEP SHA-256/MGF1 SHA-256 and a fresh AES-256-GCM key + 12-byte nonce per link.
AAD is exactly `SMProxy crypt2`; binary order is key ID8 + wrapped key384 + nonce12
+ ciphertext + tag16; output is unpadded Base64url. There is no crypt1 dependency.
Only the public key is distributed; no private key or service credentials are included.

Encryption is not provider authentication or a substitute for HTTPS/access control.
Recipients can recover the URL through their client. Existing endpoint permissions,
HWID/device limits, expiration and revocation are unchanged. Metadata/response-body
encryption is a separate feature and is not changed here.

Specification/public key: https://docs.smproxy.io/en/dev-docs/deep-links-smproxy/#crypt2-local-public-key-encryption

## Focused regression tests

```sh
node --test test/run-smproxy.cjs
```

Use the project dependencies. Tests use a temporary RSA key; no client private key or user subscription is required. Full database/API integration testing is separate.

## Administrator response rule

Place a SMProxy rule before a generic client/browser rule in the existing ordered
response rules, choosing your existing raw link template. For the built-in Xray
share-link generator (only the protocols that generator already supports):

```json
{
  "name": "SMProxy",
  "enabled": true,
  "operator": "AND",
  "conditions": [{"headerName": "user-agent", "operator": "STARTS_WITH", "value": "SMProxy/", "caseSensitive": false}],
  "responseType": "XRAY_BASE64",
  "responseModifications": {}
}
```

Do not overwrite administrator rules automatically. External mixed-protocol
templates must explicitly include SMProxy in their own client filters too; adding
SMProxy to this backend cannot change a different template service's filters.

## Encryption selection (default: none)

Public and protected individual subscription-info endpoints accept `?smproxyEncryption=none|crypt2`. Omitted means plain import; only crypt2 generates an encrypted link. Unknown choices return HTTP400. Bulk listing stays plain. A subscription-page frontend can expose this as an unchecked “Encrypt import link” option and request crypt2 only after selection; this backend PR does not add that frontend widget.

## Optional metadata failure isolation

If an import URL cannot be represented (credentials in URL, oversized/malformed
URL, or cryptographic failure), omit the optional SMProxy field/button. The original
subscription URL/body/data remains unchanged. An explicit crypt2 selection never
falls back to a plain link. This limitation affects only optional import metadata.

Service DTO construction has no encoding side effects. Individual endpoints apply
the explicit selection at the response boundary; list responses choose plain.
Wrapping a response preserves its import link without generating another RSA key
wrap. Cached metadata is reused only for the same source URL and selection.
Both individual and list API schemas include the optional field.

## Native response headers (implemented existing backend path)

Remnawave already emits custom subscription headers. Use `customResponseHeaders`
for shared fields, or `responseModifications.headers` on the existing ordered
SMProxy response rule to scope native fields to our User-Agent. The backend merges
these into actual subscription responses; this does not require a second header
engine or new HWID request handling. Existing computed quota/refill/device headers
remain panel-owned: do not override them with made-up constants.

[Ready rule JSON](smproxy-response-rule.json) is validated against the current
response-rule schema by the focused tests. Adjust its template for the protocols
your server actually provides, remove unwanted header entries, and replace the
issued Provider ID. Add routing/DNS/appearance fields only as needed using the
[public metadata contract](https://docs.smproxy.io/en/dev-docs/subscription-metadata/).
The existing header editor accepts these names. Text with Unicode/newlines should
be encoded as `base64:`; HTTP values must not contain literal newlines. Native
`s-*` settings and their aliases follow client priority and privilege checks.
Rules are not inserted or administrator settings overwritten automatically.
