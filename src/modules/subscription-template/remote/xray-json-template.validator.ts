import { RemnawaveInjectorSchema } from '@libs/contracts/models';

const MAX_JSON_NESTING_DEPTH = 64;
const MAX_REGEX_PATTERN_LENGTH = 256;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const RECOGNIZED_XRAY_TOP_LEVEL_KEYS = [
    'outbounds',
    'inbounds',
    'routing',
    'dns',
    'log',
    'policy',
    'remnawave',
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

function readQuantifierEnd(pattern: string, start: number): number {
    if (start >= pattern.length) return -1;
    const ch = pattern[start];
    if (ch === '+' || ch === '*' || ch === '?') {
        const next = pattern[start + 1];
        return next === '?' || next === '+' ? start + 2 : start + 1;
    }
    if (ch === '{') {
        const rest = pattern.slice(start);
        const match = /^\{\d+(?:,\d*)?\}[?+]?/.exec(rest);
        if (match) {
            return start + match[0].length;
        }
    }
    return -1;
}

/**
 * Checks that a regex pattern compiles and avoids ReDoS-prone constructs
 * (nested quantifiers, lookarounds, backreferences, or excessive length).
 */
export function isSafeRegexPattern(pattern: string): boolean {
    if (
        typeof pattern !== 'string' ||
        pattern.length === 0 ||
        pattern.length > MAX_REGEX_PATTERN_LENGTH
    ) {
        return false;
    }

    try {
        new RegExp(pattern);
    } catch {
        return false;
    }

    interface GroupState {
        hasInnerQuantifier: boolean;
    }

    const groupStack: GroupState[] = [];
    let inCharClass = false;
    let lastGroupHadQuantifier = false;

    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i];

        if (ch === '\\') {
            const next = pattern[i + 1];
            if (!next) return false;
            if (!inCharClass && ((next >= '1' && next <= '9') || next === 'k')) {
                // Reject backreferences
                return false;
            }
            i += 1;
            lastGroupHadQuantifier = false;
            continue;
        }

        if (ch === '[' && !inCharClass) {
            inCharClass = true;
            lastGroupHadQuantifier = false;
            continue;
        }

        if (ch === ']' && inCharClass) {
            inCharClass = false;
            lastGroupHadQuantifier = false;
            continue;
        }

        if (inCharClass) {
            continue;
        }

        if (ch === '(') {
            // Reject lookaheads and lookbehinds (?=...), (?!...), (?<=...), (?<!...)
            if (pattern[i + 1] === '?') {
                const mod = pattern[i + 2];
                if (
                    mod === '=' ||
                    mod === '!' ||
                    (mod === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!'))
                ) {
                    return false;
                }
            }
            groupStack.push({ hasInnerQuantifier: false });
            lastGroupHadQuantifier = false;
            continue;
        }

        if (ch === ')') {
            const popped = groupStack.pop();
            const qEnd = readQuantifierEnd(pattern, i + 1);
            if (qEnd !== -1) {
                const quantifierText = pattern.slice(i + 1, qEnd);
                const isRepetitive = quantifierText[0] !== '?' || quantifierText.length > 1;
                if (popped?.hasInnerQuantifier && isRepetitive) {
                    // Reject nested quantifiers such as (a+)+, (a*)*, (a|b+)+
                    return false;
                }
                if (groupStack.length > 0) {
                    groupStack[groupStack.length - 1].hasInnerQuantifier = true;
                }
                lastGroupHadQuantifier = true;
                i = qEnd - 1;
            } else {
                if (popped?.hasInnerQuantifier && groupStack.length > 0) {
                    groupStack[groupStack.length - 1].hasInnerQuantifier = true;
                }
                lastGroupHadQuantifier = false;
            }
            continue;
        }

        const qEnd = readQuantifierEnd(pattern, i);
        if (qEnd !== -1) {
            if (lastGroupHadQuantifier) {
                return false;
            }
            if (groupStack.length > 0) {
                groupStack[groupStack.length - 1].hasInnerQuantifier = true;
            }
            lastGroupHadQuantifier = true;
            i = qEnd - 1;
            continue;
        }

        lastGroupHadQuantifier = false;
    }

    return true;
}

/**
 * Validates that a parsed JSON value contains no prototype-pollution keys,
 * no NUL bytes (rejected by PostgreSQL jsonb), no circular refs, and stays within max depth.
 */
export function checkObjectSafety(
    value: unknown,
    depth = 0,
    visited: Set<object> = new Set(),
): string | null {
    if (depth > MAX_JSON_NESTING_DEPTH) {
        return `JSON nesting depth exceeds maximum allowed (${MAX_JSON_NESTING_DEPTH})`;
    }

    if (typeof value === 'string') {
        if (value.includes('\0')) {
            return 'Template contains unsupported NUL byte characters';
        }
        return null;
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
 * Safely parses a JSON string into a plain object while rejecting non-objects,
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

    const safetyError = checkObjectSafety(parsed, 0, new Set());
    if (safetyError) {
        return { ok: false, reason: safetyError };
    }

    return { ok: true, value: parsed };
}

export interface ValidateXrayJsonOptions {
    /**
     * When true, validates routing rule `outboundTag`/`balancerTag` and balancer `selector`/`fallbackTag`
     * references against declared outbounds (plus auto-generated `proxy` when applicable).
     */
    strictReferences?: boolean;
    /**
     * When true, requires at least one recognized Xray section (`outbounds`, `inbounds`, `routing`,
     * `dns`, `log`, `policy`, or `remnawave`).
     */
    requireRecognizedSection?: boolean;
}

/**
 * Validates structural and semantic compatibility of an Xray JSON template with Remnawave's
 * XrayJsonGeneratorService (standard mode and Remnawave Injector advanced mode), while allowing
 * arbitrary forward-compatible Xray top-level fields.
 */
export function validateXrayJsonTemplate(
    input: unknown,
    options?: ValidateXrayJsonOptions,
): XrayJsonValidationResult {
    const strictReferences = options?.strictReferences ?? true;
    const requireRecognizedSection = options?.requireRecognizedSection ?? true;

    if (!isPlainObject(input)) {
        return { ok: false, reason: 'Xray JSON template root must be a JSON object' };
    }

    const safetyError = checkObjectSafety(input, 0, new Set());
    if (safetyError) {
        return { ok: false, reason: safetyError };
    }

    if (requireRecognizedSection) {
        const hasRecognizedSection = RECOGNIZED_XRAY_TOP_LEVEL_KEYS.some((key) =>
            Object.prototype.hasOwnProperty.call(input, key),
        );
        if (!hasRecognizedSection) {
            return {
                ok: false,
                reason: 'JSON object does not contain any recognized Xray configuration sections (e.g. outbounds, routing, dns, inbounds)',
            };
        }
    }

    if (input.log !== undefined && !isPlainObject(input.log)) {
        return { ok: false, reason: 'Section "log" must be an object' };
    }

    if (input.policy !== undefined && !isPlainObject(input.policy)) {
        return { ok: false, reason: 'Section "policy" must be an object' };
    }

    if (input.dns !== undefined) {
        if (!isPlainObject(input.dns)) {
            return { ok: false, reason: 'Section "dns" must be an object' };
        }
        if (input.dns.servers !== undefined && !Array.isArray(input.dns.servers)) {
            return { ok: false, reason: 'Section "dns.servers" must be an array' };
        }
    }

    if (input.inbounds !== undefined) {
        if (!Array.isArray(input.inbounds)) {
            return { ok: false, reason: 'Section "inbounds" must be an array' };
        }
        for (let i = 0; i < input.inbounds.length; i += 1) {
            const inbound = input.inbounds[i];
            if (!isPlainObject(inbound)) {
                return { ok: false, reason: `Inbound at index ${i} must be an object` };
            }
            if (typeof inbound.protocol !== 'string' || inbound.protocol.trim() === '') {
                return {
                    ok: false,
                    reason: `Inbound at index ${i} must have a non-empty "protocol"`,
                };
            }
        }
    }

    const declaredOutboundTags = new Set<string>();
    if (input.outbounds !== undefined) {
        if (!Array.isArray(input.outbounds)) {
            return { ok: false, reason: 'Section "outbounds" must be an array' };
        }
        for (let i = 0; i < input.outbounds.length; i += 1) {
            const outbound = input.outbounds[i];
            if (!isPlainObject(outbound)) {
                return { ok: false, reason: `Outbound at index ${i} must be an object` };
            }
            if (typeof outbound.protocol !== 'string' || outbound.protocol.trim() === '') {
                return {
                    ok: false,
                    reason: `Outbound at index ${i} must have a non-empty "protocol"`,
                };
            }
            if (outbound.tag !== undefined) {
                if (typeof outbound.tag !== 'string' || outbound.tag.trim() === '') {
                    return {
                        ok: false,
                        reason: `Outbound at index ${i} has an invalid empty "tag"`,
                    };
                }
                if (declaredOutboundTags.has(outbound.tag)) {
                    return {
                        ok: false,
                        reason: `Duplicate outbound tag "${outbound.tag}"`,
                    };
                }
                declaredOutboundTags.add(outbound.tag);
            }
        }
    }

    const hasRemnawaveInjector = input.remnawave !== undefined;
    let parsedInjector: ReturnType<typeof RemnawaveInjectorSchema.safeParse>['data'] | undefined;

    if (hasRemnawaveInjector) {
        const injectorResult = RemnawaveInjectorSchema.safeParse(input.remnawave);
        if (!injectorResult.success) {
            return { ok: false, reason: 'Invalid "remnawave" injector configuration' };
        }

        parsedInjector = injectorResult.data;

        if (!parsedInjector.injectHosts?.length && !parsedInjector.addVirtualHostAsOutbound) {
            return {
                ok: false,
                reason: '"remnawave" injector must specify "injectHosts" or set "addVirtualHostAsOutbound: true"',
            };
        }

        if (!Array.isArray(input.outbounds)) {
            return {
                ok: false,
                reason: 'Templates using "remnawave" injector must include an "outbounds" array',
            };
        }

        for (const entry of parsedInjector.injectHosts ?? []) {
            if (
                (entry.selector.type === 'remarkRegex' || entry.selector.type === 'tagRegex') &&
                typeof entry.selector.pattern === 'string' &&
                !isSafeRegexPattern(entry.selector.pattern)
            ) {
                return {
                    ok: false,
                    reason: 'Invalid or unsafe regex pattern in remnawave.injectHosts',
                };
            }

            if (!entry.tagPrefix && !entry.useHostRemarkAsTag && !entry.useHostTagAsTag) {
                return {
                    ok: false,
                    reason: 'Each remnawave.injectHosts entry must specify tagPrefix, useHostRemarkAsTag, or useHostTagAsTag',
                };
            }

            if (entry.tagPrefix) {
                if (declaredOutboundTags.has(entry.tagPrefix)) {
                    return {
                        ok: false,
                        reason: `remnawave.injectHosts tagPrefix "${entry.tagPrefix}" conflicts with a declared outbound tag`,
                    };
                }
                if (parsedInjector.addVirtualHostAsOutbound && entry.tagPrefix === 'proxy') {
                    return {
                        ok: false,
                        reason: 'remnawave.injectHosts tagPrefix "proxy" conflicts with addVirtualHostAsOutbound',
                    };
                }
            }
        }
    }

    const generatesProxyOutbound =
        !hasRemnawaveInjector || Boolean(parsedInjector?.addVirtualHostAsOutbound);

    if (generatesProxyOutbound && declaredOutboundTags.has('proxy')) {
        return {
            ok: false,
            reason: 'Outbound tag "proxy" conflicts with the auto-generated Remnawave proxy outbound',
        };
    }

    if (input.routing !== undefined) {
        if (!isPlainObject(input.routing)) {
            return { ok: false, reason: 'Section "routing" must be an object' };
        }

        const balancerTags = new Set<string>();
        const balancersList: Array<Record<string, unknown>> = [];

        if (input.routing.balancers !== undefined) {
            if (!Array.isArray(input.routing.balancers)) {
                return { ok: false, reason: 'Section "routing.balancers" must be an array' };
            }
            for (let i = 0; i < input.routing.balancers.length; i += 1) {
                const balancer = input.routing.balancers[i];
                if (!isPlainObject(balancer)) {
                    return { ok: false, reason: `Balancer at index ${i} must be an object` };
                }
                if (typeof balancer.tag !== 'string' || balancer.tag.trim() === '') {
                    return {
                        ok: false,
                        reason: `Balancer at index ${i} must have a non-empty "tag"`,
                    };
                }
                if (balancerTags.has(balancer.tag)) {
                    return { ok: false, reason: `Duplicate balancer tag "${balancer.tag}"` };
                }
                if (
                    !Array.isArray(balancer.selector) ||
                    balancer.selector.length === 0 ||
                    !balancer.selector.every((s) => typeof s === 'string' && s.trim().length > 0)
                ) {
                    return {
                        ok: false,
                        reason: `Balancer "${balancer.tag}" must define a non-empty string array "selector"`,
                    };
                }
                balancerTags.add(balancer.tag);
                balancersList.push(balancer);
            }
        }

        const rulesList: Array<Record<string, unknown>> = [];
        if (input.routing.rules !== undefined) {
            if (!Array.isArray(input.routing.rules)) {
                return { ok: false, reason: 'Section "routing.rules" must be an array' };
            }
            for (let i = 0; i < input.routing.rules.length; i += 1) {
                const rule = input.routing.rules[i];
                if (!isPlainObject(rule)) {
                    return { ok: false, reason: `Routing rule at index ${i} must be an object` };
                }
                rulesList.push(rule);
            }
        }

        if (strictReferences) {
            const knownOutboundTags = new Set(declaredOutboundTags);
            if (generatesProxyOutbound) {
                knownOutboundTags.add('proxy');
            }

            const hasDynamicInjectedOutbounds = Boolean(
                parsedInjector?.injectHosts && parsedInjector.injectHosts.length > 0,
            );

            for (let i = 0; i < rulesList.length; i += 1) {
                const rule = rulesList[i];
                if (rule.balancerTag !== undefined) {
                    if (typeof rule.balancerTag !== 'string' || rule.balancerTag.trim() === '') {
                        return {
                            ok: false,
                            reason: `Routing rule at index ${i} has an invalid "balancerTag"`,
                        };
                    }
                    if (!balancerTags.has(rule.balancerTag)) {
                        return {
                            ok: false,
                            reason: `Routing rule at index ${i} references unknown balancerTag "${rule.balancerTag}"`,
                        };
                    }
                }

                if (rule.outboundTag !== undefined) {
                    if (typeof rule.outboundTag !== 'string' || rule.outboundTag.trim() === '') {
                        return {
                            ok: false,
                            reason: `Routing rule at index ${i} has an invalid "outboundTag"`,
                        };
                    }
                    if (!hasDynamicInjectedOutbounds && !knownOutboundTags.has(rule.outboundTag)) {
                        return {
                            ok: false,
                            reason: `Routing rule at index ${i} references unknown outboundTag "${rule.outboundTag}"`,
                        };
                    }
                }
            }

            for (const balancer of balancersList) {
                if (balancer.fallbackTag !== undefined) {
                    if (
                        typeof balancer.fallbackTag !== 'string' ||
                        balancer.fallbackTag.trim() === ''
                    ) {
                        return {
                            ok: false,
                            reason: `Balancer "${balancer.tag}" has an invalid "fallbackTag"`,
                        };
                    }
                    if (
                        !hasDynamicInjectedOutbounds &&
                        !knownOutboundTags.has(balancer.fallbackTag)
                    ) {
                        return {
                            ok: false,
                            reason: `Balancer "${balancer.tag}" references unknown fallbackTag "${balancer.fallbackTag}"`,
                        };
                    }
                }

                if (!hasDynamicInjectedOutbounds) {
                    const selectors = balancer.selector as string[];
                    const allKnownTags = [...knownOutboundTags];
                    for (const prefix of selectors) {
                        const hasMatch = allKnownTags.some((tag) => tag.startsWith(prefix));
                        if (!hasMatch) {
                            return {
                                ok: false,
                                reason: `Balancer "${balancer.tag}" selector "${prefix}" does not match any outbound tag`,
                            };
                        }
                    }
                }
            }
        }
    }

    return { ok: true };
}
