// Isolated focused runner using the project's existing TypeScript dependency.
// Transpiles actual source in memory; no production hooks or generated files.
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const resolve = Module._resolveFilename;
Module._resolveFilename = function (name, parent, ...args) {
    if (name.startsWith('@common/')) name = path.join(root, 'src/common', name.slice(8));
    if (name.startsWith('@libs/contracts/')) name = path.join(root, 'libs/contract', name.slice(16));
    const candidate = name.startsWith('.') ? path.resolve(path.dirname(parent.filename), name) : name;
    if (candidate.endsWith('.js') && fs.existsSync(candidate.slice(0, -3) + '.ts')) name = candidate.slice(0, -3) + '.ts';
    else if (path.isAbsolute(candidate) && fs.existsSync(candidate + '.ts')) name = candidate + '.ts';
    else if (path.isAbsolute(candidate) && fs.existsSync(path.join(candidate, 'index.ts'))) name = path.join(candidate, 'index.ts');
    return resolve.call(this, name, parent, ...args);
};
for (const ext of ['.ts', '.cts']) require.extensions[ext] = (module, filename) => {
    const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    });
    module._compile(output.outputText, filename);
};
require('./smproxy-link.test.cts');
