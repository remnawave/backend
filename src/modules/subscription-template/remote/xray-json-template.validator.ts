const MAX_JSON_NESTING_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const RECOGNIZED_XRAY_TOP_LEVEL_KEYS = [
    'outbounds',
    'inbounds',
    'routing',
    'dns',
    'log',
    'policy',
] as const;

export type XrayJsonValidationResult = { ok: true } | { ok: false; reason: string };

export type XrayJsonParseResult =
    | { ok: true; value: Record<string, unknown> }
    | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function checkObjectSafety(
    value: unknown,
    depth = 0,
    visited: Set<object> = new Set(),
): string | null {
    if (depth > MAX_JSON_NESTING_DEPTH) {
        return `JSON nesting depth exceeds maximum allowed (${MAX_JSON_NESTING_DEPTH})`;
    }

    if (typeof value === 'string') {
        return value.includes('\0') ? 'Template contains unsupported NUL byte characters' : null;
    }

    if (value === null || typeof value !== 'object') {
        return null;
    }

    if (visited.has(value)) {
        return 'Circular object references are not allowed';
    }
    visited.add(value);

    try {
        if (Array.isArray(value)) {
            for (const item of value) {
                const err = checkObjectSafety(item, depth + 1, visited);
                if (err) return err;
            }
            return null;
        }

        if (!isPlainObject(value)) {
            return 'Template contains non-plain object values';
        }

        for (const key of Object.keys(value)) {
            if (FORBIDDEN_KEYS.has(key)) {
                return `Forbidden property key "${key}" is not allowed`;
            }
            if (key.includes('\0')) {
                return 'Template property keys must not contain NUL bytes';
            }
            const err = checkObjectSafety(value[key], depth + 1, visited);
            if (err) return err;
        }

        return null;
    } finally {
        visited.delete(value);
    }
}

/**
 * Safely parses a remote JSON string into a plain object while rejecting non-objects,
 * prototype-pollution keys (`__proto__`, `constructor`, `prototype`), NUL bytes, and excessive depth.
 */
export function safeParseJsonObject(rawText: string): XrayJsonParseResult {
    const trimmed = rawText.trim();
    if (!trimmed) {
        return { ok: false, reason: 'Remote template response is empty' };
    }

    if (trimmed.startsWith('<')) {
        return { ok: false, reason: 'Remote template response is HTML/XML instead of JSON' };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed, (key, value) => {
            if (key !== '' && FORBIDDEN_KEYS.has(key)) {
                throw new Error(`Forbidden property key "${key}"`);
            }
            if (key.includes('\0') || (typeof value === 'string' && value.includes('\0'))) {
                throw new Error('Unsupported NUL byte character in JSON');
            }
            return value;
        });
    } catch (error) {
        const message =
            error instanceof Error &&
            (error.message.startsWith('Forbidden property key') ||
                error.message.startsWith('Unsupported NUL byte'))
                ? error.message
                : 'Remote template response is not valid JSON';
        return { ok: false, reason: message };
    }

    if (!isPlainObject(parsed)) {
        return { ok: false, reason: 'Xray JSON template root must be a JSON object' };
    }

    const safetyError = checkObjectSafety(parsed);
    if (safetyError) {
        return { ok: false, reason: safetyError };
    }

    return { ok: true, value: parsed };
}

function failValidation(reason: string): XrayJsonValidationResult {
    return { ok: false, reason };
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Validates structural and compatibility invariants of a remote Xray JSON template with
 * Remnawave's standard XrayJsonGeneratorService while allowing forward-compatible Xray keys.
 * Remote templates reject `remnawave` injector blocks in the MVP to eliminate ReDoS and
 * outbound-amplification surfaces from untrusted remote sources without restricting manual templates.
 *
 * Limitations: structural/compatibility check only (not a full Xray-core schema or runtime
 * validator). Protocol-specific `settings`/`streamSettings`, routing CIDR/domain syntax, and
 * external `geoip`/`geosite` asset references are not executed against `xray` on the backend.
 */
export function validateXrayJsonTemplate(input: unknown): XrayJsonValidationResult {
    if (!isPlainObject(input)) {
        return failValidation('Xray JSON template root must be a JSON object');
    }

    const safetyError = checkObjectSafety(input);
    if (safetyError) {
        return failValidation(safetyError);
    }

    if (input.remnawave !== undefined) {
        return failValidation(
            'Remote templates do not support the "remnawave" injector; use Manual mode for advanced Remnawave Injector templates',
        );
    }

    if (!RECOGNIZED_XRAY_TOP_LEVEL_KEYS.some((key) => Object.hasOwn(input, key))) {
        return failValidation(
            'JSON object does not contain any recognized Xray configuration sections (e.g. outbounds, routing, dns, inbounds)',
        );
    }

    if (input.log !== undefined && !isPlainObject(input.log)) {
        return failValidation('Section "log" must be an object');
    }

    if (input.policy !== undefined && !isPlainObject(input.policy)) {
        return failValidation('Section "policy" must be an object');
    }

    if (input.dns !== undefined) {
        if (!isPlainObject(input.dns)) {
            return failValidation('Section "dns" must be an object');
        }
        if (input.dns.servers !== undefined && !Array.isArray(input.dns.servers)) {
            return failValidation('Section "dns.servers" must be an array');
        }
    }

    if (input.inbounds !== undefined) {
        if (!Array.isArray(input.inbounds)) {
            return failValidation('Section "inbounds" must be an array');
        }
        for (let i = 0; i < input.inbounds.length; i += 1) {
            const inbound = input.inbounds[i];
            if (!isPlainObject(inbound) || !isNonEmptyString(inbound.protocol)) {
                return failValidation(`Inbound at index ${i} must be an object with a "protocol"`);
            }
        }
    }

    const declaredOutboundTags = new Set<string>();
    if (input.outbounds !== undefined) {
        if (!Array.isArray(input.outbounds)) {
            return failValidation('Section "outbounds" must be an array');
        }
        for (let i = 0; i < input.outbounds.length; i += 1) {
            const outbound = input.outbounds[i];
            if (!isPlainObject(outbound) || !isNonEmptyString(outbound.protocol)) {
                return failValidation(`Outbound at index ${i} must be an object with a "protocol"`);
            }
            if (outbound.tag !== undefined) {
                if (!isNonEmptyString(outbound.tag)) {
                    return failValidation(`Outbound at index ${i} has an invalid empty "tag"`);
                }
                if (declaredOutboundTags.has(outbound.tag)) {
                    return failValidation(`Duplicate outbound tag "${outbound.tag}"`);
                }
                declaredOutboundTags.add(outbound.tag);
            }
        }
    }

    if (declaredOutboundTags.has('proxy')) {
        return failValidation(
            'Outbound tag "proxy" conflicts with the auto-generated Remnawave proxy outbound',
        );
    }

    if (input.routing !== undefined) {
        if (!isPlainObject(input.routing)) {
            return failValidation('Section "routing" must be an object');
        }

        const knownOutboundTags = new Set(declaredOutboundTags);
        knownOutboundTags.add('proxy');

        const balancerTags = new Set<string>();
        const balancers = input.routing.balancers;
        if (balancers !== undefined) {
            if (!Array.isArray(balancers)) {
                return failValidation('Section "routing.balancers" must be an array');
            }
            for (let i = 0; i < balancers.length; i += 1) {
                const balancer = balancers[i];
                if (!isPlainObject(balancer) || !isNonEmptyString(balancer.tag)) {
                    return failValidation(`Balancer at index ${i} must be an object with a "tag"`);
                }
                if (balancerTags.has(balancer.tag)) {
                    return failValidation(`Duplicate balancer tag "${balancer.tag}"`);
                }
                if (
                    !Array.isArray(balancer.selector) ||
                    balancer.selector.length === 0 ||
                    !balancer.selector.every(isNonEmptyString)
                ) {
                    return failValidation(
                        `Balancer "${balancer.tag}" must define a non-empty string array "selector"`,
                    );
                }
                if (balancer.fallbackTag !== undefined) {
                    if (!isNonEmptyString(balancer.fallbackTag)) {
                        return failValidation(
                            `Balancer "${balancer.tag}" has an invalid "fallbackTag"`,
                        );
                    }
                    if (!knownOutboundTags.has(balancer.fallbackTag)) {
                        return failValidation(
                            `Balancer "${balancer.tag}" references unknown fallbackTag "${balancer.fallbackTag}"`,
                        );
                    }
                }
                const allTags = [...knownOutboundTags];
                for (const prefix of balancer.selector) {
                    if (!allTags.some((tag) => tag.startsWith(prefix))) {
                        return failValidation(
                            `Balancer "${balancer.tag}" selector "${prefix}" does not match any outbound tag`,
                        );
                    }
                }
                balancerTags.add(balancer.tag);
            }
        }

        const rules = input.routing.rules;
        if (rules !== undefined) {
            if (!Array.isArray(rules)) {
                return failValidation('Section "routing.rules" must be an array');
            }
            for (let i = 0; i < rules.length; i += 1) {
                const rule = rules[i];
                if (!isPlainObject(rule)) {
                    return failValidation(`Routing rule at index ${i} must be an object`);
                }
                if (rule.balancerTag !== undefined) {
                    if (
                        !isNonEmptyString(rule.balancerTag) ||
                        !balancerTags.has(rule.balancerTag)
                    ) {
                        return failValidation(
                            `Routing rule at index ${i} references invalid or unknown balancerTag`,
                        );
                    }
                }
                if (rule.outboundTag !== undefined) {
                    if (
                        !isNonEmptyString(rule.outboundTag) ||
                        !knownOutboundTags.has(rule.outboundTag)
                    ) {
                        return failValidation(
                            `Routing rule at index ${i} references invalid or unknown outboundTag`,
                        );
                    }
                }
            }
        }
    }

    return { ok: true };
}
