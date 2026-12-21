// Local ESLint plugin enforcing SafeRange architecture and error-handling rules.
// Rules:
//   saferange/no-swallowed-catch   every catch (try/catch or promise.catch) must throw or return a SafeRangeError
//   saferange/component-boundaries src/ layer import rules (components never import each other)
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SWALLOW_MESSAGE = 'Do not swallow errors. Wrap in SafeRangeError(component, step, cause) and rethrow.';
const COMPONENT_MESSAGE = 'Components cannot import each other. Pass data via src/contracts/ and wire in src/handlers/.';

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

/** True when `node` (not descending into nested functions) contains a throw or `return new SafeRangeError(...)`. */
function handlesError(node) {
  if (node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(handlesError);
  if (node.type === 'ThrowStatement') return true;
  if (
    node.type === 'ReturnStatement' &&
    node.argument?.type === 'NewExpression' &&
    node.argument.callee.type === 'Identifier' &&
    node.argument.callee.name === 'SafeRangeError'
  ) {
    return true;
  }
  return Object.entries(node).some(([key, child]) => {
    if (key === 'parent' || child === null || typeof child !== 'object') return false;
    if (!Array.isArray(child) && FUNCTION_TYPES.has(child.type)) return false;
    return handlesError(child);
  });
}

const noSwallowedCatch = {
  meta: {
    type: 'problem',
    docs: { description: 'Forbid catch handlers that neither rethrow nor return a SafeRangeError.' },
    schema: [],
    messages: { swallowed: SWALLOW_MESSAGE },
  },
  create(context) {
    return {
      CatchClause(node) {
        if (!handlesError(node.body)) context.report({ node, messageId: 'swallowed' });
      },
      // promise.catch(handler) and promise.then(onOk, onError) with an inline handler
      CallExpression(node) {
        if (node.callee.type !== 'MemberExpression' || node.callee.property.type !== 'Identifier') return;
        const method = node.callee.property.name;
        const handler = method === 'catch' ? node.arguments[0] : method === 'then' ? node.arguments[1] : undefined;
        if (!handler || (handler.type !== 'ArrowFunctionExpression' && handler.type !== 'FunctionExpression')) return;
        const body = handler.body.type === 'BlockStatement' ? handler.body : null;
        if (body === null || !handlesError(body)) context.report({ node: handler, messageId: 'swallowed' });
      },
    };
  },
};

function toPosix(path) {
  return path.split(sep).join('/');
}

/** Classify a repo-relative posix path into a SafeRange layer. */
function layerOf(relPath) {
  // A loose file directly in src/components/ is treated as its own component (it may not import real ones).
  const component = /^src\/components\/([^/]+)(?:\/|$)/.exec(relPath);
  if (component) return { layer: 'component', name: component[1] };
  if (relPath.startsWith('src/contracts/')) return { layer: 'contracts' };
  if (relPath.startsWith('src/shared/')) return { layer: 'shared' };
  if (relPath.startsWith('src/handlers/')) return { layer: 'handlers' };
  if (relPath.startsWith('src/')) return { layer: 'src-other' };
  return { layer: 'outside-src' };
}

/** Resolve an import specifier to a repo-relative posix path, or null for npm packages. */
function resolveSpecifier(fromFile, specifier) {
  if (specifier.startsWith('.')) return toPosix(relative(ROOT, resolve(dirname(fromFile), specifier)));
  if (isAbsolute(specifier)) return toPosix(relative(ROOT, specifier));
  if (/^(src|tests|static|scripts)(\/|$)/.test(specifier)) return specifier;
  return null;
}

function isAllowed(from, target) {
  const to = layerOf(target);
  switch (from.layer) {
    case 'component':
      return to.layer === 'contracts' || to.layer === 'shared' || (to.layer === 'component' && to.name === from.name);
    case 'contracts':
      return to.layer === 'contracts';
    case 'shared':
      return to.layer === 'contracts' || to.layer === 'shared';
    case 'handlers':
      return to.layer !== 'outside-src';
    case 'src-other':
      // Forge wiring (src/index.ts, src/forge/*) may also statically import the demo seed JSON so the bundler embeds it.
      return to.layer !== 'outside-src' || /^seed\/[^/]+\.json$/.test(target);
    default:
      return true;
  }
}

const componentBoundaries = {
  meta: {
    type: 'problem',
    docs: { description: 'Enforce SafeRange layer boundaries for imports inside src/.' },
    schema: [],
    messages: {
      component: COMPONENT_MESSAGE,
      contracts: 'src/contracts/ may only import other src/contracts/ files.',
      shared: 'src/shared/ may only import src/contracts/ and src/shared/.',
      outside: 'src/ files must not import from outside src/ (tests, static, scripts).',
    },
  },
  create(context) {
    const filename = context.filename;
    const from = layerOf(toPosix(relative(ROOT, filename)));
    if (from.layer === 'outside-src') return {};

    function check(sourceNode) {
      if (!sourceNode || sourceNode.type !== 'Literal' || typeof sourceNode.value !== 'string') return;
      const target = resolveSpecifier(filename, sourceNode.value);
      if (target === null || isAllowed(from, target)) return;
      const messageId =
        from.layer === 'component' ? 'component' : from.layer === 'contracts' ? 'contracts' : from.layer === 'shared' ? 'shared' : 'outside';
      context.report({ node: sourceNode, messageId });
    }

    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      TSImportEqualsDeclaration: (node) => {
        if (node.moduleReference.type === 'TSExternalModuleReference') check(node.moduleReference.expression);
      },
      CallExpression: (node) => {
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') check(node.arguments[0]);
      },
    };
  },
};

export default {
  meta: { name: 'eslint-plugin-saferange' },
  rules: {
    'no-swallowed-catch': noSwallowedCatch,
    'component-boundaries': componentBoundaries,
  },
};
