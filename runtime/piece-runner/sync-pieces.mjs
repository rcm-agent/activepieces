import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED_KEYS = new Set(['slug', 'authType', 'exportName', 'actions', 'excludeActions', 'includeActions']);
const ALLOWED_AUTH_TYPES = new Set(['OAUTH2', 'SECRET_TEXT', 'BASIC_AUTH', 'CUSTOM_AUTH']);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const PIECE_PREFIX = '@activepieces/piece-';
const HASH_BEGIN = '# BEGIN GENERATED PIECES (sync-pieces.mjs)';
const HASH_END = '# END GENERATED PIECES (sync-pieces.mjs)';
const JS_BEGIN = '  // BEGIN GENERATED PIECES (sync-pieces.mjs)';
const JS_END = '  // END GENERATED PIECES (sync-pieces.mjs)';

function syncPieces({ runnerRoot = defaultRunnerRoot, repositoryRoot = resolve(runnerRoot, '../..'), manifestsOnly = false, check = false } = {}) {
  const specs = loadSpecs({ runnerRoot, repositoryRoot });
  const updates = [
    { path: join(runnerRoot, 'package.json'), content: renderManifest({ runnerRoot, specs }) },
    {
      path: join(runnerRoot, 'Dockerfile'),
      content: replaceRegion({
        file: 'runtime/piece-runner/Dockerfile',
        content: readFileSync(join(runnerRoot, 'Dockerfile'), 'utf8'),
        begin: HASH_BEGIN,
        end: HASH_END,
        bodyLines: specs.map(({ slug }) => `COPY packages/pieces/community/${slug}/package.json \${LAMBDA_TASK_ROOT}/packages/pieces/community/${slug}/package.json`),
      }),
    },
    {
      path: join(runnerRoot, 'Dockerfile.dockerignore'),
      content: replaceRegion({
        file: 'runtime/piece-runner/Dockerfile.dockerignore',
        content: readFileSync(join(runnerRoot, 'Dockerfile.dockerignore'), 'utf8'),
        begin: HASH_BEGIN,
        end: HASH_END,
        bodyLines: specs.map(({ slug }) => `!packages/pieces/community/${slug}/package.json`),
      }),
    },
  ];
  let actionCount = 0;
  if (!manifestsOnly) {
    const require = createRequire(join(runnerRoot, 'package.json'));
    const entryLines = [];
    for (const spec of specs) {
      const resolved = resolveInstalledPiece({ runnerRoot, require, spec });
      for (const action of resolved.actions) {
        const authField = spec.authType ? `, authType: ${jsSingle(spec.authType)}` : '';
        entryLines.push(`  { piece: ${jsSingle(spec.piece)}, action: ${jsSingle(action)}, exportName: ${jsSingle(resolved.exportName)}, forkDirectory: ${jsSingle(spec.slug)}${authField} },`);
        actionCount += 1;
      }
    }
    updates.push({
      path: join(runnerRoot, 'catalog.mjs'),
      content: replaceRegion({
        file: 'runtime/piece-runner/catalog.mjs',
        content: readFileSync(join(runnerRoot, 'catalog.mjs'), 'utf8'),
        begin: JS_BEGIN,
        end: JS_END,
        bodyLines: entryLines,
      }),
    });
  }
  const changed = [];
  for (const update of updates) {
    const current = readFileSync(update.path, 'utf8');
    if (current !== update.content) {
      changed.push(relative(repositoryRoot, update.path));
      if (!check) writeFileSync(update.path, update.content);
    }
  }
  return { pieces: specs.length, actions: actionCount, changed };
}

function loadSpecs({ runnerRoot, repositoryRoot }) {
  const raw = readJson(join(runnerRoot, 'pieces.json'));
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('pieces.json must be a non-empty JSON array.');
  const seen = new Set();
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`pieces.json[${index}] must be an object.`);
    for (const key of Object.keys(item)) {
      if (!ALLOWED_KEYS.has(key)) throw new Error(`pieces.json[${index}] has unsupported key "${key}".`);
    }
    const { slug, authType, exportName, actions, excludeActions, includeActions } = item;
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw new Error(`pieces.json[${index}].slug is invalid: ${String(slug)}`);
    if (seen.has(slug)) throw new Error(`pieces.json contains duplicate slug "${slug}".`);
    seen.add(slug);
    if (authType !== undefined && !ALLOWED_AUTH_TYPES.has(authType)) {
      throw new Error(`pieces.json[${slug}].authType must be one of ${[...ALLOWED_AUTH_TYPES].join(', ')}.`);
    }
    if (exportName !== undefined && (typeof exportName !== 'string' || !IDENT_RE.test(exportName))) {
      throw new Error(`pieces.json[${slug}].exportName is not a valid JS identifier: ${String(exportName)}`);
    }
    if (actions !== undefined && (excludeActions !== undefined || includeActions !== undefined)) {
      throw new Error(`pieces.json[${slug}] cannot combine "actions" with "excludeActions" or "includeActions".`);
    }
    for (const [field, value, nonEmpty] of [['actions', actions, true], ['excludeActions', excludeActions, false], ['includeActions', includeActions, false]]) {
      if (value === undefined) continue;
      if (!Array.isArray(value) || (nonEmpty && value.length === 0) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
        throw new Error(`pieces.json[${slug}].${field} must be ${nonEmpty ? 'a non-empty ' : 'an '}array of non-empty strings.`);
      }
      if (new Set(value).size !== value.length) throw new Error(`pieces.json[${slug}].${field} contains duplicate action names.`);
    }
    const piece = `${PIECE_PREFIX}${slug}`;
    const forkPath = join(repositoryRoot, 'packages/pieces/community', slug, 'package.json');
    if (!existsSync(forkPath)) throw new Error(`Missing fork package manifest for "${slug}": ${forkPath}`);
    const fork = readJson(forkPath);
    if (fork.name !== piece) throw new Error(`Expected ${forkPath} name "${piece}", found "${fork.name}".`);
    if (typeof fork.version !== 'string' || !SEMVER_RE.test(fork.version)) {
      throw new Error(`Expected exact semver in ${forkPath}, found "${fork.version}".`);
    }
    return { slug, piece, version: fork.version, authType, exportName, actions, excludeActions, includeActions };
  });
}

function renderManifest({ runnerRoot, specs }) {
  const manifest = readJson(join(runnerRoot, 'package.json'));
  const entries = Object.entries(manifest.dependencies ?? {}).filter(([name]) => !name.startsWith(PIECE_PREFIX));
  for (const { piece, version } of specs) entries.push([piece, version]);
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  manifest.dependencies = Object.fromEntries(entries);
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function resolveInstalledPiece({ runnerRoot, require, spec }) {
  const installedManifestPath = join(runnerRoot, 'node_modules', spec.piece, 'package.json');
  if (!existsSync(installedManifestPath)) {
    throw new Error(`Installed package missing for ${spec.piece}@${spec.version}. Run: node runtime/piece-runner/sync-pieces.mjs --manifests && npm --prefix runtime/piece-runner install --package-lock-only --ignore-scripts && npm --prefix runtime/piece-runner ci --ignore-scripts`);
  }
  const installed = readJson(installedManifestPath);
  if (installed.version !== spec.version) {
    throw new Error(`Version mismatch for ${spec.piece}: installed ${installed.version}, fork ${spec.version}. Re-lock and run npm ci --ignore-scripts.`);
  }
  const imported = require(spec.piece);
  const exportName = resolveExportName({ imported, spec });
  const piece = imported[exportName];
  const declarations = (Array.isArray(piece.auth) ? piece.auth : [piece.auth]).filter(Boolean);
  const admitted = spec.authType === undefined ? declarations : declarations.filter((declaration) => declaration.type === spec.authType);
  if (admitted.length !== 1 || !ALLOWED_AUTH_TYPES.has(admitted[0].type)) {
    const kinds = declarations.map((declaration) => declaration.type).join(', ') || 'none';
    throw new Error(`Piece "${spec.slug}" must admit exactly one supported auth type (declared: ${kinds}; configured: ${spec.authType ?? 'unspecified'}).`);
  }
  const actionMap = piece.metadata?.()?.actions;
  if (!actionMap || typeof actionMap !== 'object' || Array.isArray(actionMap)) {
    throw new Error(`Piece "${spec.slug}" metadata().actions is unavailable.`);
  }
  let actions;
  if (spec.actions !== undefined) {
    for (const name of spec.actions) {
      if (!Object.hasOwn(actionMap, name)) throw new Error(`Piece "${spec.slug}" is missing pinned action "${name}".`);
    }
    actions = spec.actions;
  } else {
    const excluded = new Set(spec.excludeActions ?? []);
    const included = new Set(spec.includeActions ?? []);
    for (const name of included) {
      if (!Object.hasOwn(actionMap, name)) throw new Error(`Piece "${spec.slug}" includeActions entry "${name}" does not exist.`);
      excluded.delete(name);
    }
    actions = Object.keys(actionMap).filter((name) => !excluded.has(name) && (included.has(name) || !isCustomApiCallAction(name, piece.getAction(name))));
  }
  if (actions.length === 0) throw new Error(`Piece "${spec.slug}" resolved zero actions.`);
  for (const name of actions) {
    if (typeof piece.getAction(name)?.run !== 'function') {
      throw new Error(`Piece "${spec.slug}" action "${name}" has no callable run function.`);
    }
  }
  return { exportName, actions };
}

function resolveExportName({ imported, spec }) {
  if (spec.exportName !== undefined) {
    if (!isPieceExport(imported?.[spec.exportName])) {
      throw new Error(`Piece "${spec.slug}" exportName "${spec.exportName}" is not a Piece object.`);
    }
    return spec.exportName;
  }
  const byObject = new Map();
  for (const [key, value] of Object.entries(imported ?? {})) {
    if (!isPieceExport(value)) continue;
    const keys = byObject.get(value) ?? [];
    keys.push(key);
    byObject.set(value, keys);
  }
  if (byObject.size !== 1) {
    const candidates = [...byObject.values()].flat().join(', ') || 'none';
    throw new Error(`Piece "${spec.slug}" expected 1 Piece export, found ${byObject.size} (${candidates}); set exportName in pieces.json.`);
  }
  const [keys] = byObject.values();
  const preferred = spec.slug.replace(/-([a-z0-9])/g, (_, char) => char.toUpperCase());
  return keys.includes(preferred) ? preferred : [...keys].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))[0];
}

function isCustomApiCallAction(name, action) {
  const normalized = name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll('-', '_').toLowerCase();
  if (/(?:^|_)(?:custom_api_call|raw_http_request|custom_request)$/.test(normalized)) return true;
  const props = action?.props;
  return Boolean(props && Object.hasOwn(props, 'url') && Object.hasOwn(props, 'method') && props.method?.type === 'STATIC_DROPDOWN');
}

function isPieceExport(value) {
  return value !== null && typeof value === 'object' && typeof value.getAction === 'function' && typeof value.metadata === 'function';
}

function replaceRegion({ file, content, begin, end, bodyLines }) {
  const lines = content.split('\n');
  const starts = lines.flatMap((line, index) => (line === begin ? [index] : []));
  const ends = lines.flatMap((line, index) => (line === end ? [index] : []));
  if (starts.length !== 1 || ends.length !== 1 || starts[0] >= ends[0]) {
    throw new Error(`Expected one ordered marker pair (${begin} .. ${end}) in ${file}.`);
  }
  return [...lines.slice(0, starts[0] + 1), ...bodyLines, ...lines.slice(ends[0])].join('\n');
}

function jsSingle(value) {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\r', '\\r').replaceAll('\n', '\\n')}'`;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function main(argv = process.argv.slice(2)) {
  const flags = new Set(argv);
  const valid = new Set(['--manifests', '--check']);
  if (flags.size !== argv.length || [...flags].some((flag) => !valid.has(flag))) {
    throw new Error('Usage: node runtime/piece-runner/sync-pieces.mjs [--manifests] [--check]');
  }
  const check = flags.has('--check');
  const manifestsOnly = flags.has('--manifests');
  const result = syncPieces({ manifestsOnly, check });
  if (check && result.changed.length > 0) {
    console.error(`Piece runner files out of sync with runtime/piece-runner/pieces.json:\n${result.changed.map((file) => `- ${file}`).join('\n')}\nRun: node runtime/piece-runner/sync-pieces.mjs${manifestsOnly ? ' --manifests' : ''}`);
    process.exitCode = 1;
    return;
  }
  const summary = manifestsOnly ? `${result.pieces} piece manifests` : `${result.pieces} pieces, ${result.actions} actions`;
  const verb = check ? 'In sync' : result.changed.length ? `Updated (${result.changed.join(', ')})` : 'Already in sync';
  console.log(`${verb}: ${summary}.`);
}

const defaultRunnerRoot = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

export { syncPieces };
