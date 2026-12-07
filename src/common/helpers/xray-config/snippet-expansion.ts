interface SnippetTemplate {
    snippets?: unknown;
    dns?: unknown;
    routing?: { rules?: unknown };
}

const CLIENT_ROOT_SNIPPET_KEYS = new Set(['dns', 'log', 'geodata']);

function getSnippetReference(item: unknown): string | undefined {
    if (!item || typeof item !== 'object' || !('snippet' in item)) return;
    return typeof item.snippet === 'string' && item.snippet ? item.snippet : undefined;
}

export function replaceSnippetsInArray<T>(
    items: T[],
    snippets: ReadonlyMap<string, unknown>,
): void {
    for (let i = items.length - 1; i >= 0; i--) {
        const name = getSnippetReference(items[i]);
        if (!name) continue;

        const snippet = snippets.get(name);
        if (Array.isArray(snippet)) {
            items.splice(i, 1, ...(snippet as T[]));
        } else if (snippet) {
            items[i] = snippet as T;
        } else {
            items.splice(i, 1);
        }
    }
}

export function collectRootSnippetFields(
    names: unknown,
    snippets: ReadonlyMap<string, unknown>,
): Record<string, unknown> {
    const fields: Record<string, unknown> = Object.create(null);
    if (!Array.isArray(names)) return fields;

    for (const name of names) {
        if (typeof name !== 'string') continue;
        const snippet = snippets.get(name);
        for (const part of Array.isArray(snippet) ? snippet : [snippet]) {
            if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
            Object.assign(fields, part);
        }
    }
    return fields;
}

export function collectClientXraySnippetNames(template: SnippetTemplate): string[] {
    const names = Array.isArray(template.snippets)
        ? template.snippets.filter((name): name is string => typeof name === 'string')
        : [];
    if (Array.isArray(template.routing?.rules)) {
        for (const rule of template.routing.rules) {
            const name = getSnippetReference(rule);
            if (name) names.push(name);
        }
    }
    return names;
}

export function expandClientXraySnippets<T extends SnippetTemplate>(
    template: T,
    snippets: ReadonlyMap<string, unknown>,
): T {
    const rules = template.routing?.rules;
    const hasRuleSnippets = Array.isArray(rules) && rules.some(getSnippetReference);
    if (!('snippets' in template) && !hasRuleSnippets) return template;

    const rootFields = Object.fromEntries(
        Object.entries(collectRootSnippetFields(template.snippets, snippets)).filter(
            ([key]) => CLIENT_ROOT_SNIPPET_KEYS.has(key) && !(key in template),
        ),
    );
    // The editor displays the root reference first; JSONB does not preserve that position.
    const result = { ...rootFields, ...template };
    delete result.snippets;
    if (hasRuleSnippets) {
        const expandedRules: unknown[] = [...rules];
        replaceSnippetsInArray(expandedRules, snippets);
        result.routing = { ...result.routing, rules: expandedRules };
    }
    return result;
}
