#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const PIECES_ROOT = path.join(REPO_ROOT, 'packages', 'pieces', 'community');
const OUTPUT_DIR = path.join(SCRIPT_DIR, 'generated', 'pilot');
const PIECE_OUTPUT_DIR = path.join(OUTPUT_DIR, 'pieces');
const INDEX_OUTPUT_PATH = path.join(OUTPUT_DIR, 'index.json');
const TRIGGER_CANDIDATES_OUTPUT_PATH = path.join(OUTPUT_DIR, 'trigger_candidates.json');
const SCHEMA_VERSION = 'activepieces-catalog-candidate.v1';
const RUNTIME_STATUS = 'candidate_only';
const UPSTREAM_REPO = 'activepieces/activepieces';
const UPSTREAM_COMMIT = '59c94f454ef3afed9974b41650e3d78067918328';
const PILOT_PIECES = [
  'slack', 'discord', 'gmail', 'google-sheets', 'google-calendar', 'google-drive',
  'hubspot', 'github', 'notion', 'microsoft-outlook', 'microsoft-outlook-calendar',
  'microsoft-teams', 'microsoft-excel-365', 'microsoft-onedrive', 'microsoft-sharepoint',
  'quickbooks', 'quickbooks-sandbox', 'xero',
];
// A vendor's test environment (Intuit's sandbox company): Start never lists it for a customer org (index `environment`).
const SANDBOX_PIECES = new Set(['quickbooks-sandbox']);
const TRIGGER_STRATEGY_FAMILY = { POLLING: 'POLLING', WEBHOOK: 'WEBHOOK', APP_WEBHOOK: 'WEBHOOK' };
const DEFAULT_CUSTOM_API_ACTION = {
  name: 'custom_api_call',
  display_name: 'Custom API Call',
  description: 'Make a custom API call to a specific endpoint',
};
const ESCAPE_MAP = { n: '\n', r: '\r', t: '\t' };

const fail = (message) => { throw new Error(message); };
const assert = (condition, message) => { if (!condition) fail(message); };
const toRepoPath = (filePath) => path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
const readJson = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8'));
const pieceArtifactPath = (slug) => path.join(PIECE_OUTPUT_DIR, `${slug}.json`);
const triggerCandidateId = (pieceSlug, triggerName) => `activepieces_candidate.${pieceSlug}.${triggerName}`;
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const lineNumberAt = (code, index) => (index < 0 ? 1 : code.slice(0, index).split('\n').length);

function requiredString(value, label) {
  assert(typeof value === 'string' && value.trim() !== '', `${label} must be a non-empty string.`);
  return value;
}

function assertPositiveInt(value, label) {
  assert(Number.isInteger(value) && value >= 1, `${label} must be a positive integer.`);
}

function assertEqualArrays(actual, expected, description) {
  assert(
    actual.length === expected.length && actual.every((value, index) => value === expected[index]),
    `${description} mismatch. Expected ${expected.join(', ')}, got ${actual.join(', ')}.`,
  );
}

function sortObjectKeys(value) {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, sortObjectKeys(value[key])]),
  );
}

const stableJson = (value) => `${JSON.stringify(sortObjectKeys(value), null, 2)}\n`;

// Unified JS token skipper for comments, quotes, template literals, and regex literals.
function skipJsToken(code, index, { allowRegex = true, nestedTemplate = true } = {}) {
  const char = code[index];
  const next = code[index + 1];
  if (char === '/' && next === '/') {
    const end = code.indexOf('\n', index + 2);
    return end === -1 ? code.length - 1 : end;
  }
  if (char === '/' && next === '*') {
    const end = code.indexOf('*/', index + 2);
    return end === -1 ? code.length - 1 : end + 1;
  }
  if (char === '\'' || char === '"' || (char === '`' && !nestedTemplate)) {
    for (let cursor = index + 1; cursor < code.length; cursor += 1) {
      if (code[cursor] === '\\') cursor += 1;
      else if (code[cursor] === char) return cursor;
    }
    return code.length - 1;
  }
  if (char === '`') {
    for (let cursor = index + 1; cursor < code.length; cursor += 1) {
      if (code[cursor] === '\\') cursor += 1;
      else if (code[cursor] === '`') return cursor;
      else if (code[cursor] === '$' && code[cursor + 1] === '{') {
        cursor = findMatchingPair(code, cursor + 1, '{', '}');
      }
    }
    fail(`Unterminated template literal at index ${index}.`);
  }
  if (allowRegex && char === '/') {
    const previous = code.slice(0, index).trimEnd().at(-1);
    if (!previous || !/[([=:,!?&|;{}]/.test(previous)) return -1;
    let inClass = false;
    for (let cursor = index + 1; cursor < code.length; cursor += 1) {
      const ch = code[cursor];
      if (ch === '\\') cursor += 1;
      else if (ch === '\n' || ch === '\r') break;
      else if (ch === '[') inClass = true;
      else if (ch === ']') inClass = false;
      else if (ch === '/' && !inClass) return cursor;
    }
    fail(`Unterminated regular expression at index ${index}.`);
  }
  return -1;
}

function findMatchingPair(code, start, open, close) {
  assert(code[start] === open, `Expected "${open}" at index ${start}.`);
  let depth = 0;
  for (let index = start; index < code.length; index += 1) {
    const skipped = skipJsToken(code, index);
    if (skipped !== -1) {
      index = skipped;
      continue;
    }
    if (code[index] === open) depth += 1;
    else if (code[index] === close && --depth === 0) return index;
  }
  fail(`Unable to find matching "${close}" for "${open}" at index ${start}.`);
}

function splitTopLevel(code) {
  const values = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < code.length; index += 1) {
    const skipped = skipJsToken(code, index, { allowRegex: false, nestedTemplate: false });
    if (skipped !== -1) {
      index = skipped;
      continue;
    }
    const char = code[index];
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth -= 1;
    else if (char === ',' && depth === 0) {
      values.push(code.slice(start, index));
      start = index + 1;
    }
  }
  values.push(code.slice(start));
  return values;
}

function isModuleCodeAt(code, targetIndex) {
  let depth = 0;
  for (let index = 0; index <= targetIndex; index += 1) {
    if (index === targetIndex) return depth === 0;
    const skipped = skipJsToken(code, index);
    if (skipped !== -1) {
      if (targetIndex <= skipped) return false;
      index = skipped;
      continue;
    }
    const char = code[index];
    if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char) && --depth < 0) return false;
  }
  return false;
}

function findModuleDeclaration(code, pattern) {
  return [...code.matchAll(pattern)].find((match) => isModuleCodeAt(code, match.index));
}

function readQuotedString(code, start) {
  const quote = code[start];
  let value = '';
  for (let index = start + 1; index < code.length; index += 1) {
    const char = code[index];
    if (char === '\\') {
      index += 1;
      const escaped = code[index];
      if (escaped !== undefined) value += ESCAPE_MAP[escaped] ?? escaped;
    } else if (char === quote) {
      return value;
    } else {
      value += char;
    }
  }
  fail(`Unterminated string literal starting at ${start}.`);
}

function findFieldValueIndex(object, fieldName, { required = true, contextLabel = 'object' } = {}) {
  const match = new RegExp(`\\b${escapeRegExp(fieldName)}\\s*:`).exec(object);
  if (!match) {
    assert(!required, `Missing required field "${fieldName}" in ${contextLabel}.`);
    return -1;
  }
  let index = match.index + match[0].length;
  while (/\s/.test(object[index] ?? '')) index += 1;
  return index;
}

function readBracketContent(object, fieldName) {
  const valueIndex = findFieldValueIndex(object, fieldName, { required: false });
  if (valueIndex === -1) return null;
  const bracketStart = object.indexOf('[', valueIndex);
  if (bracketStart === -1) return null;
  return object.slice(bracketStart + 1, findMatchingPair(object, bracketStart, '[', ']'));
}

function readStringField(object, fieldName, { required = true, contextLabel = 'object' } = {}) {
  const valueIndex = findFieldValueIndex(object, fieldName, { required, contextLabel });
  if (valueIndex === -1) return null;
  if (!'\'"`'.includes(object[valueIndex] ?? '')) {
    assert(!required, `Field "${fieldName}" must be a string literal in ${contextLabel}.`);
    return null;
  }
  return readQuotedString(object, valueIndex);
}

function readStringOrEnumField({ object, fieldName, enumValues, sourceCode, contextLabel }) {
  const valueIndex = findFieldValueIndex(object, fieldName, { contextLabel });
  if ('\'"`'.includes(object[valueIndex] ?? '')) return readQuotedString(object, valueIndex);
  const rest = object.slice(valueIndex);
  const identifier = rest.match(/^([A-Za-z_$][\w$]*)(?=\s*[,}])/);
  if (identifier && sourceCode) {
    const declaration = findModuleDeclaration(
      sourceCode,
      new RegExp(`^\\s*(?:export\\s+)?const\\s+${escapeRegExp(identifier[1])}\\s*=\\s*(['"])(?:\\\\.|(?!\\1)[^\\r\\n])*\\1\\s*;?\\s*$`, 'gm'),
    );
    if (declaration) {
      const literalStart = declaration.index + declaration[0].indexOf(declaration[1], declaration[0].indexOf('=') + 1);
      return readQuotedString(sourceCode, literalStart);
    }
  }
  const enumMatch = rest.match(/^([A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*)/);
  if (enumMatch && enumValues.has(enumMatch[1])) return enumValues.get(enumMatch[1]);
  fail(`Field "${fieldName}" must be a string literal, local string constant, or known enum in ${contextLabel}.`);
}

function readEnumStringValues(code, enumName) {
  const enumIndex = code.indexOf(`enum ${enumName}`);
  if (enumIndex === -1) return new Map();
  const braceStart = code.indexOf('{', enumIndex);
  const enumCode = code.slice(braceStart + 1, findMatchingPair(code, braceStart, '{', '}'));
  const values = new Map();
  for (const match of enumCode.matchAll(/([A-Za-z_$][\w$]*)\s*=\s*(['"`])/g)) {
    values.set(`${enumName}.${match[1]}`, readQuotedString(enumCode, match.index + match[0].length - 1));
  }
  return values;
}

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const resolved = [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]
    .find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
  assert(resolved, `Unable to resolve import "${specifier}" from ${toRepoPath(fromFile)}.`);
  return resolved;
}

function parseImports(code, fromFile) {
  const imports = new Map();
  for (const match of code.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const sourceFile = resolveImport(fromFile, match[2]);
    for (const raw of splitTopLevel(match[1])) {
      const part = raw.trim();
      if (!part || part.startsWith('type ')) continue;
      const alias = part.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (alias) imports.set(alias[2] ?? alias[1], sourceFile);
    }
  }
  return imports;
}

function followReExport(symbol, sourceFile) {
  const code = fs.readFileSync(sourceFile, 'utf8');
  const statements = [...code.matchAll(/\bexport(\s*\{[^}]*\}\s*from\s*['"][^'"]+['"])/g)]
    .map((match) => `import${match[1]}`)
    .join('\n');
  const target = parseImports(statements, sourceFile).get(symbol);
  return target ? followReExport(symbol, target) : sourceFile;
}

function extractCallObjects(code, callName) {
  const calls = [];
  const pattern = new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(callName)}\\s*\\(\\s*\\{`, 'g');
  let match;
  while ((match = pattern.exec(code)) !== null) {
    const objectStart = match.index + match[0].length - 1;
    const objectEnd = findMatchingPair(code, objectStart, '{', '}');
    calls.push({ objectCode: code.slice(objectStart, objectEnd + 1), sourceLine: lineNumberAt(code, objectStart) });
    pattern.lastIndex = objectEnd + 1;
  }
  return calls;
}

function readTopLevelArrayLiteral(code, fieldPattern, sourceFile) {
  const match = code.match(fieldPattern);
  assert(match && match.index !== undefined, `Unable to find array literal in ${toRepoPath(sourceFile)}.`);
  const bracketStart = code.indexOf('[', match.index + match[0].length);
  assert(bracketStart !== -1, `Missing array literal bracket in ${toRepoPath(sourceFile)}.`);
  return { code: code.slice(bracketStart + 1, findMatchingPair(code, bracketStart, '[', ']')), start: bracketStart + 1 };
}

function splitTopLevelObjectLiterals(code) {
  const objects = [];
  for (let index = 0; index < code.length; index += 1) {
    if (code[index] !== '{') continue;
    const end = findMatchingPair(code, index, '{', '}');
    objects.push({ objectCode: code.slice(index, end + 1), start: index });
    index = end;
  }
  return objects;
}

function extractAuth({ authSymbol, indexCode, indexImports, indexPath }) {
  const importedFile = indexImports.get(authSymbol);
  const localDecl = findModuleDeclaration(
    indexCode,
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${escapeRegExp(authSymbol)}\\s*=`, 'gm'),
  );
  assert(importedFile || localDecl, `Unable to resolve auth symbol "${authSymbol}" from ${toRepoPath(indexPath)}.`);
  const sourceFile = importedFile ? followReExport(authSymbol, importedFile) : indexPath;
  const code = fs.readFileSync(sourceFile, 'utf8');
  const types = [];
  if (code.includes('PieceAuth.OAuth2(')) types.push('oauth2');
  if (code.includes('PieceAuth.CustomAuth(')) types.push('custom_auth');
  if (code.includes('PieceAuth.SecretText(') && types.length === 0) types.push('secret_text');
  assert(types.length > 0, `Unable to infer auth type for ${authSymbol} in ${toRepoPath(sourceFile)}.`);
  return sortObjectKeys({ declared_symbol: authSymbol, source_path: toRepoPath(sourceFile), types: [...new Set(types)] });
}

function extractOperationsFromSource({ sourceFile, callName, symbol, kind }) {
  const code = fs.readFileSync(sourceFile, 'utf8');
  const calls = extractCallObjects(code, callName);
  assert(calls.length > 0, `No ${callName} call found for ${symbol} in ${toRepoPath(sourceFile)}.`);
  return calls.map((call) => {
    const contextLabel = `${kind} ${symbol} in ${toRepoPath(sourceFile)}:${call.sourceLine}`;
    const base = {
      name: readStringOrEnumField({ object: call.objectCode, fieldName: 'name', enumValues: new Map(), sourceCode: code, contextLabel }),
      display_name: readStringField(call.objectCode, 'displayName', { contextLabel }),
      description: readStringField(call.objectCode, 'description', { required: false, contextLabel }),
      source_path: toRepoPath(sourceFile),
      source_line: call.sourceLine,
    };
    if (kind !== 'trigger') return base;
    const strategy = call.objectCode.match(/\btype\s*:\s*TriggerStrategy\.([A-Z_]+)/);
    return { ...base, trigger_strategy: strategy ? strategy[1] : null };
  });
}

function extractGithubTriggers(sourceFile) {
  const code = fs.readFileSync(sourceFile, 'utf8');
  const imports = parseImports(code, sourceFile);
  const githubEventTypes = readEnumStringValues(code, 'GithubEventType');
  const registered = readTopLevelArrayLiteral(code, /export\s+const\s+registered\s*=/, sourceFile);
  const triggers = splitTopLevelObjectLiterals(registered.code).map((objectInfo) => {
    const eventName = readStringOrEnumField({
      object: objectInfo.objectCode,
      fieldName: 'name',
      enumValues: githubEventTypes,
      contextLabel: `registered GitHub trigger in ${toRepoPath(sourceFile)}`,
    });
    const contextLabel = `registered GitHub trigger ${eventName}`;
    return {
      name: `trigger_${eventName}`,
      display_name: readStringField(objectInfo.objectCode, 'displayName', { contextLabel }),
      description: readStringField(objectInfo.objectCode, 'description', { contextLabel }),
      source_path: toRepoPath(sourceFile),
      source_line: lineNumberAt(code, registered.start + objectInfo.start),
      trigger_strategy: 'WEBHOOK',
    };
  });

  const arrayLit = readTopLevelArrayLiteral(code, /export\s+const\s+githubTriggers\s*=/, sourceFile);
  for (const element of splitTopLevel(arrayLit.code).map((item) => item.trim()).filter(Boolean)) {
    if (element.startsWith('...registered.map(')) continue;
    const identifier = element.match(/^([A-Za-z_$][\w$]*)/)?.[1];
    const imported = imports.get(identifier);
    assert(imported, `Unable to resolve GitHub trigger symbol "${identifier}" in ${toRepoPath(sourceFile)}.`);
    triggers.push(...extractOperationsFromSource({ sourceFile: imported, callName: 'createTrigger', symbol: identifier, kind: 'trigger' }));
  }
  return triggers;
}

function extractOperations({ kind, pieceSlug, pieceObjectCode, indexCode, indexPath, indexImports }) {
  const fieldName = kind === 'action' ? 'actions' : 'triggers';
  const callName = kind === 'action' ? 'createAction' : 'createTrigger';
  const contextLabel = `${pieceSlug} createPiece`;
  const valueIndex = findFieldValueIndex(pieceObjectCode, fieldName, { contextLabel });
  let elements;
  if (pieceObjectCode[valueIndex] === '[') {
    elements = splitTopLevel(pieceObjectCode.slice(valueIndex + 1, findMatchingPair(pieceObjectCode, valueIndex, '[', ']')));
  } else {
    const id = pieceObjectCode.slice(valueIndex).match(/^([A-Za-z_$][\w$]*)/)?.[1];
    assert(id, `Missing array or identifier field "${fieldName}" in ${contextLabel}.`);
    elements = [id];
  }

  const operations = [];
  for (const element of elements) {
    // Upstream groups array entries under whole-line and block comments (e.g. `// audience:'ai' agent atomics`).
    const trimmed = element.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').trim();
    if (!trimmed) continue;
    if (kind === 'action' && trimmed.startsWith('createCustomApiCallAction(')) {
      const idx = indexCode.indexOf('createCustomApiCallAction(', indexCode.indexOf('actions:'));
      assert(idx !== -1, `Unable to locate custom API call action in ${toRepoPath(indexPath)}.`);
      operations.push({ ...DEFAULT_CUSTOM_API_ACTION, source_path: toRepoPath(indexPath), source_line: lineNumberAt(indexCode, idx) });
      continue;
    }
    const identifier = trimmed.match(/^([A-Za-z_$][\w$]*)/)?.[1];
    assert(identifier, `Unsupported ${kind} array element in ${pieceSlug}: ${trimmed.slice(0, 80)}`);
    const sourceFile = indexImports.get(identifier);
    assert(sourceFile, `Unable to resolve ${kind} symbol "${identifier}" in ${toRepoPath(indexPath)}.`);
    operations.push(
      ...(kind === 'trigger' && identifier === 'githubTriggers'
        ? extractGithubTriggers(sourceFile)
        : extractOperationsFromSource({ sourceFile, callName, symbol: identifier, kind })),
    );
  }

  const seen = new Set();
  return operations
    .map((operation) => {
      assert(!seen.has(operation.name), `${pieceSlug} has duplicate ${kind} "${operation.name}".`);
      seen.add(operation.name);
      return sortObjectKeys(operation);
    })
    .sort((left, right) => left.name.localeCompare(right.name));
}

function buildPieceArtifact(slug) {
  const pieceDir = path.join(PIECES_ROOT, slug);
  assert(fs.existsSync(pieceDir) && fs.statSync(pieceDir).isDirectory(), `Missing pilot piece directory for ${slug}: ${toRepoPath(pieceDir)}`);
  const indexPath = path.join(pieceDir, 'src', 'index.ts');
  const packageJson = readJson(path.join(pieceDir, 'package.json'));
  const indexCode = fs.readFileSync(indexPath, 'utf8');
  const indexImports = parseImports(indexCode, indexPath);
  const calls = extractCallObjects(indexCode, 'createPiece');
  assert(calls.length === 1, `Expected one createPiece call in ${toRepoPath(indexPath)}, got ${calls.length}.`);
  const object = calls[0].objectCode;

  const exportMatch = indexCode.match(/export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*createPiece\s*\(/);
  assert(exportMatch, `Unable to find exported createPiece symbol for ${slug}.`);
  const authIdx = findFieldValueIndex(object, 'auth');
  const authSymbol = object.slice(authIdx).match(/^([A-Za-z_$][\w$]*)/)?.[1];
  assert(authSymbol, 'Unable to read identifier field "auth".');

  const categoriesRaw = readBracketContent(object, 'categories');
  const authorsRaw = readBracketContent(object, 'authors');
  const pieceMetadata = sortObjectKeys({
    slug,
    export_name: exportMatch[1],
    display_name: readStringField(object, 'displayName'),
    description: readStringField(object, 'description', { required: false }),
    minimum_supported_release: readStringField(object, 'minimumSupportedRelease', { required: false }),
    logo_url: readStringField(object, 'logoUrl'),
    categories: categoriesRaw ? [...new Set([...categoriesRaw.matchAll(/PieceCategory\.([A-Z0-9_]+)/g)].map((m) => m[1]))].sort() : [],
    authors: authorsRaw
      ? splitTopLevel(authorsRaw).map((item) => item.trim()).filter((item) => item && '\'"`'.includes(item[0])).map((item) => readQuotedString(item, 0))
      : [],
    auth_symbol: authSymbol,
  });

  const opBase = { pieceSlug: slug, pieceObjectCode: object, indexCode, indexPath, indexImports };
  return sortObjectKeys({
    schema_version: SCHEMA_VERSION,
    runtime_status: RUNTIME_STATUS,
    runtime_execution: {
      supported: false,
      status: RUNTIME_STATUS,
      note: 'Generated catalog candidate only; Activepieces runtime execution is out of scope.',
    },
    provenance: {
      upstream_repo: UPSTREAM_REPO,
      upstream_commit: UPSTREAM_COMMIT,
      piece_path: toRepoPath(pieceDir),
      index_path: toRepoPath(indexPath),
      extractor_path: toRepoPath(SCRIPT_PATH),
    },
    package: {
      name: requiredString(packageJson.name, `${slug} package name`),
      version: requiredString(packageJson.version, `${slug} package version`),
    },
    piece: pieceMetadata,
    auth: extractAuth({ authSymbol, indexCode, indexImports, indexPath }),
    actions: extractOperations({ ...opBase, kind: 'action' }),
    triggers: extractOperations({ ...opBase, kind: 'trigger' }),
  });
}

function triggerStrategyFamily(strategy) {
  return TRIGGER_STRATEGY_FAMILY[strategy] ?? fail(`Unsupported trigger strategy for generated candidate: ${strategy}.`);
}

function buildTriggerCandidateRecord(artifact, trigger) {
  const pieceSlug = artifact.piece.slug;
  const triggerStrategy = requiredString(trigger.trigger_strategy, `${pieceSlug} trigger ${trigger.name} trigger_strategy`);
  return sortObjectKeys({
    candidate_id: triggerCandidateId(pieceSlug, trigger.name),
    runtime_status: RUNTIME_STATUS,
    runtime_execution: {
      supported: false,
      status: RUNTIME_STATUS,
      note: 'Generated trigger candidate only; RCM-owned trigger catalog promotion is required before execution.',
    },
    piece_slug: pieceSlug,
    piece_display_name: artifact.piece.display_name,
    package_name: artifact.package.name,
    package_version: artifact.package.version,
    auth_types: artifact.auth.types,
    trigger_name: trigger.name,
    display_name: trigger.display_name,
    description: trigger.description,
    trigger_strategy: triggerStrategy,
    trigger_strategy_family: triggerStrategyFamily(triggerStrategy),
    source_path: trigger.source_path,
    source_line: trigger.source_line,
  });
}

function buildTriggerCandidatesList(artifacts) {
  return artifacts
    .flatMap((artifact) => artifact.triggers.map((trigger) => buildTriggerCandidateRecord(artifact, trigger)))
    .sort((left, right) =>
      (PILOT_PIECES.indexOf(left.piece_slug) - PILOT_PIECES.indexOf(right.piece_slug))
      || left.trigger_name.localeCompare(right.trigger_name));
}

function buildCatalog() {
  const artifacts = PILOT_PIECES.map(buildPieceArtifact);
  const triggers = buildTriggerCandidatesList(artifacts);
  const triggerCandidates = sortObjectKeys({
    schema_version: SCHEMA_VERSION,
    runtime_status: RUNTIME_STATUS,
    upstream_commit: UPSTREAM_COMMIT,
    extractor_path: toRepoPath(SCRIPT_PATH),
    artifact_root: toRepoPath(OUTPUT_DIR),
    trigger_count: triggers.length,
    triggers,
  });
  const index = sortObjectKeys({
    schema_version: SCHEMA_VERSION,
    runtime_status: RUNTIME_STATUS,
    upstream_commit: UPSTREAM_COMMIT,
    extractor_path: toRepoPath(SCRIPT_PATH),
    artifact_root: toRepoPath(OUTPUT_DIR),
    trigger_candidates_artifact_path: toRepoPath(TRIGGER_CANDIDATES_OUTPUT_PATH),
    trigger_candidate_count: triggers.length,
    pieces: artifacts.map((artifact) => ({
      slug: artifact.piece.slug,
      artifact_path: toRepoPath(pieceArtifactPath(artifact.piece.slug)),
      package_name: artifact.package.name,
      package_version: artifact.package.version,
      display_name: artifact.piece.display_name,
      environment: SANDBOX_PIECES.has(artifact.piece.slug) ? 'sandbox' : 'production',
      auth_types: artifact.auth.types,
      action_count: artifact.actions.length,
      trigger_count: artifact.triggers.length,
      runtime_status: artifact.runtime_status,
    })),
  });
  validateCatalog({ artifacts, index, triggerCandidates });
  return { artifacts, index, triggerCandidates };
}

function validateTriggerCandidateRecord(candidate) {
  assert(candidate && typeof candidate === 'object' && !Array.isArray(candidate), 'Trigger candidate must be an object.');
  const candidateId = requiredString(candidate.candidate_id, 'trigger candidate_id');
  const pieceSlug = requiredString(candidate.piece_slug, `${candidateId} piece_slug`);
  const triggerName = requiredString(candidate.trigger_name, `${candidateId} trigger_name`);
  const expectedId = triggerCandidateId(pieceSlug, triggerName);
  assert(candidateId === expectedId, `Trigger candidate_id mismatch. Expected ${expectedId}, got ${candidateId}.`);
  assert(!candidateId.includes('@activepieces/piece-'), `Trigger candidate_id must not be a raw Activepieces package ID: ${candidateId}.`);
  assert(candidate.runtime_status === RUNTIME_STATUS, `${candidateId} runtime_status must be candidate_only.`);
  assert(candidate.runtime_execution?.supported === false, `${candidateId} runtime_execution.supported must be false.`);
  const packageName = requiredString(candidate.package_name, `${candidateId} package_name`);
  assert(packageName.startsWith('@activepieces/piece-'), `${candidateId} package_name must be an Activepieces piece package.`);
  for (const field of ['piece_display_name', 'package_version', 'display_name', 'source_path']) {
    requiredString(candidate[field], `${candidateId} ${field}`);
  }
  assertPositiveInt(candidate.source_line, `${candidateId} source_line`);
  const expectedFamily = triggerStrategyFamily(requiredString(candidate.trigger_strategy, `${candidateId} trigger_strategy`));
  assert(candidate.trigger_strategy_family === expectedFamily, `${candidateId} trigger_strategy_family must be ${expectedFamily}.`);
  assert(Array.isArray(candidate.auth_types) && candidate.auth_types.length > 0, `${candidateId} auth_types must be a non-empty string array.`);
  candidate.auth_types.forEach((value) => requiredString(value, `${candidateId} auth_types`));
}

function validateCatalog({ artifacts, index, triggerCandidates }) {
  assert(artifacts.length === PILOT_PIECES.length, `Expected ${PILOT_PIECES.length} artifacts, got ${artifacts.length}.`);
  assertEqualArrays(artifacts.map((artifact) => artifact.piece.slug), PILOT_PIECES, 'pilot artifact order');

  assert(index.schema_version === SCHEMA_VERSION, 'Index schema_version mismatch.');
  assert(index.runtime_status === RUNTIME_STATUS, 'Index runtime_status must be candidate_only.');
  assert(index.trigger_candidates_artifact_path === toRepoPath(TRIGGER_CANDIDATES_OUTPUT_PATH), 'Index trigger_candidates_artifact_path mismatch.');
  assert(index.trigger_candidate_count === triggerCandidates.triggers.length, 'Index trigger_candidate_count mismatch.');
  assert(Array.isArray(index.pieces) && index.pieces.length === artifacts.length, 'Index pieces list does not match artifact count.');
  assertEqualArrays(index.pieces.map((p) => p.slug), artifacts.map((a) => a.piece.slug), 'index slugs');

  for (const artifact of artifacts) {
    const slug = artifact?.piece?.slug ?? 'unknown';
    assert(artifact.schema_version === SCHEMA_VERSION, `${slug} schema_version mismatch.`);
    assert(artifact.runtime_status === RUNTIME_STATUS, `${slug} runtime_status must be candidate_only.`);
    assert(artifact.runtime_execution?.supported === false, `${slug} runtime_execution.supported must be false.`);
    assert(/^[0-9a-f]{40}$/.test(artifact.provenance?.upstream_commit ?? ''), `${slug} upstream_commit must be a 40-character git SHA.`);
    requiredString(artifact.package?.name, `${slug} package.name`);
    requiredString(artifact.package?.version, `${slug} package.version`);
    requiredString(artifact.piece?.display_name, `${slug} piece.display_name`);
    if (artifact.piece?.description !== null) requiredString(artifact.piece?.description, `${slug} piece.description`);
    requiredString(artifact.piece?.logo_url, `${slug} piece.logo_url`);
    assert(Array.isArray(artifact.auth?.types) && artifact.auth.types.length > 0, `${slug} must include at least one auth type.`);
    for (const [kind, operations] of [['action', artifact.actions], ['trigger', artifact.triggers]]) {
      assert(Array.isArray(operations) && (kind !== 'action' || operations.length > 0), `${slug} must include at least one ${kind}.`);
      const names = new Set();
      for (const op of operations) {
        for (const field of ['name', 'display_name', 'source_path']) requiredString(op[field], `${slug} ${kind}.${field}`);
        assertPositiveInt(op.source_line, `${slug} ${kind} ${op.name} source_line`);
        assert(!names.has(op.name), `${slug} has duplicate ${kind} name ${op.name}.`);
        names.add(op.name);
        if (kind === 'trigger') requiredString(op.trigger_strategy, `${slug} trigger ${op.name} trigger_strategy`);
      }
    }
  }

  assert(triggerCandidates.schema_version === SCHEMA_VERSION, 'Trigger candidates schema_version mismatch.');
  assert(triggerCandidates.runtime_status === RUNTIME_STATUS, 'Trigger candidates runtime_status must be candidate_only.');
  assert(Array.isArray(triggerCandidates.triggers), 'Trigger candidates artifact must include a triggers array.');
  assert(triggerCandidates.trigger_count === triggerCandidates.triggers.length, 'Trigger candidates trigger_count mismatch.');
  assertEqualArrays(
    triggerCandidates.triggers.map((c) => c.candidate_id),
    buildTriggerCandidatesList(artifacts).map((c) => c.candidate_id),
    'trigger candidate order',
  );
  const seen = new Set();
  for (const candidate of triggerCandidates.triggers) {
    validateTriggerCandidateRecord(candidate);
    assert(!seen.has(candidate.candidate_id), `Duplicate trigger candidate_id ${candidate.candidate_id}.`);
    seen.add(candidate.candidate_id);
  }
  const firstCandidate = triggerCandidates.triggers[0];
  assert(firstCandidate, 'Cannot run legacy trigger candidate rejection check without candidates.');
  let legacyRejected = false;
  try {
    validateTriggerCandidateRecord({ ...firstCandidate, candidate_id: firstCandidate.package_name });
  } catch (error) {
    if (error instanceof Error && error.message.includes('Trigger candidate_id mismatch')) legacyRejected = true;
    else throw error;
  }
  assert(legacyRejected, 'Legacy Activepieces package ID was accepted as a trigger candidate_id.');
}

function main() {
  const command = process.argv[2] ?? 'generate';
  assert(['generate', 'check', 'validate'].includes(command), `Unknown command "${command}". Use generate, check, or validate.`);
  if (command === 'validate') {
    validateCatalog({
      artifacts: PILOT_PIECES.map((slug) => readJson(pieceArtifactPath(slug))),
      index: readJson(INDEX_OUTPUT_PATH),
      triggerCandidates: readJson(TRIGGER_CANDIDATES_OUTPUT_PATH),
    });
    console.log(`Validated ${PILOT_PIECES.length} pilot artifacts in ${toRepoPath(OUTPUT_DIR)}.`);
    return;
  }
  const { artifacts, index, triggerCandidates } = buildCatalog();
  const outputs = [
    [INDEX_OUTPUT_PATH, stableJson(index)],
    [TRIGGER_CANDIDATES_OUTPUT_PATH, stableJson(triggerCandidates)],
    ...artifacts.map((artifact) => [pieceArtifactPath(artifact.piece.slug), stableJson(artifact)]),
  ];
  if (command === 'check') {
    for (const [filePath, expectedText] of outputs) {
      assert(fs.readFileSync(filePath, 'utf8') === expectedText, `Generated artifact is stale: ${toRepoPath(filePath)}`);
    }
    console.log(`Generated artifacts are current for ${PILOT_PIECES.length} pilot pieces.`);
    return;
  }
  fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(PIECE_OUTPUT_DIR, { recursive: true });
  for (const [filePath, text] of outputs) fs.writeFileSync(filePath, text);
  console.log(`Wrote ${PILOT_PIECES.length} pilot artifacts to ${toRepoPath(OUTPUT_DIR)}.`);
}

main();
