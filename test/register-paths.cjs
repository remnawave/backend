'use strict';

const Module = require('node:module');
const path = require('node:path');

const distRoot = path.resolve(__dirname, '..', '.test-dist');

const ALIAS_PREFIXES = [
    ['@common/', path.join(distRoot, 'src', 'common') + path.sep],
    ['@integration-modules/', path.join(distRoot, 'src', 'integration-modules') + path.sep],
    ['@modules/', path.join(distRoot, 'src', 'modules') + path.sep],
    ['@libs/contracts/', path.join(distRoot, 'libs', 'contract') + path.sep],
    ['@contract/', path.join(distRoot, 'libs', 'contract') + path.sep],
    ['@queue/', path.join(distRoot, 'src', 'queue') + path.sep],
    ['@scheduler/', path.join(distRoot, 'src', 'scheduler') + path.sep],
];

const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveWithAliases(request, parent, isMain, options) {
    for (const [prefix, target] of ALIAS_PREFIXES) {
        if (request.startsWith(prefix)) {
            const rewritten = target + request.slice(prefix.length);
            return originalResolveFilename.call(this, rewritten, parent, isMain, options);
        }
    }
    return originalResolveFilename.call(this, request, parent, isMain, options);
};
