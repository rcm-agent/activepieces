import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { runnerErrors } from './errors.mjs';
import { runnerTriggerCatalog } from './trigger-catalog.mjs';

function validateTuple({ piece, version, action }) {
  const entry = entries.find((candidate) => candidate.piece === piece
    && candidate.version === version && candidate.action === action);
  if (!entry) throw refusal({ code: 'ACTION_NOT_ALLOWLISTED', message: 'The piece, version and action must be allowlisted.' });
  return entry;
}

function loadAction({ piece, version, action, packageRoot = runnerRoot }) {
  const entry = validateTuple({ piece, version, action });
  const loaded = loadPiece({ entry, packageRoot });
  const installedAction = loaded.piece?.getAction(entry.action);
  if (!installedAction || typeof installedAction.run !== 'function') {
    throw refusal({ code: 'ACTION_NOT_ALLOWLISTED', message: `The allowlisted action ${entry.piece}/${entry.action} is missing from the installed piece.` });
  }
  authDeclarations({ piece: loaded.piece, authType: entry.authType });
  return { ...loaded, action: installedAction };
}

function loadPiece({ entry, packageRoot }) {
  const installed = readJson({ path: join(packageRoot, 'node_modules', entry.piece, 'package.json') });
  if (installed.version !== entry.version) throw versionMismatch();
  const require = createRequire(join(packageRoot, 'package.json'));
  const imported = require(entry.piece);
  const installedPiece = imported[entry.exportName];
  return { entry, piece: installedPiece };
}

function prepare({ request, packageRoot = runnerRoot }) {
  const loaded = loadAction({ ...request, packageRoot });
  return { ...loaded, ...prepareInputs({ request, loaded, declarations: loaded.action.props }) };
}

function loadTrigger({ packageRoot = runnerRoot, ...request }) {
  const loaded = runnerTriggerCatalog.load({ request, entries, loadPiece, packageRoot });
  authDeclarations({ piece: loaded.piece, authType: loaded.entry.authType });
  return loaded;
}

function validateTriggerTuple(request) {
  return loadTrigger({ ...request, packageRoot: runnerRoot }).entry;
}

function prepareTrigger({ request, packageRoot = runnerRoot }) {
  const loaded = loadTrigger({ ...request, packageRoot });
  return { ...loaded, ...prepareInputs({ request, loaded, declarations: loaded.trigger.props }) };
}

function prepareInputs({ request, loaded, declarations, requireRequired = true }) {
  const auth = buildAuth({ authType: request.auth_type, auth: request.auth, piece: loaded.piece, admittedAuthType: loaded.entry.authType });
  const props = request.props ?? {};
  validateProps({ declarations, props, requireRequired });
  return { auth, props: withDefaults({ declarations, props: withFiles({ declarations, props }) }) };
}

function withFiles({ declarations, props }) {
  return Object.fromEntries(Object.entries(props).map(([name, value]) => {
    const { type, properties } = declarations[name];
    if (type === 'FILE') return [name, toFile({ value })];
    if (type === 'ARRAY' && properties && Array.isArray(value)) return [name, value.map((item) => withFiles({ declarations: properties, props: item }))];
    return [name, value];
  }));
}

function toFile({ value: { filename, base64 } }) {
  const extension = /\.([^./\\]+)$/.exec(filename)?.[1];
  return { filename, data: Buffer.from(base64, 'base64'), base64, ...(extension ? { extension } : {}) };
}

function isFileValue(value) {
  return isRecord(value) && Object.keys(value).length === 2 && nonemptyString(value.filename) && value.filename.length <= 255
    && nonemptyString(value.base64) && value.base64.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value.base64);
}

function validateLoader({ request, packageRoot = runnerRoot }) {
  const loaded = Object.hasOwn(request, 'trigger') ? loadTrigger({ ...request, packageRoot }) : loadAction({ ...request, packageRoot });
  const operation = loaded.trigger ?? loaded.action;
  const name = request.property;
  const declaration = typeof name === 'string' && Object.hasOwn(operation.props, name) ? operation.props[name] : undefined;
  const callback = request.mode === 'options' ? 'options' : 'props';
  const types = request.mode === 'options' ? ['DROPDOWN', 'MULTI_SELECT_DROPDOWN'] : request.mode === 'props' ? ['DYNAMIC'] : [];
  const excluded = loaded.entry.loaderRefused?.some((item) => item.piece === request.piece && item.action === request.action && item.property === name);
  if (!declaration || !types.includes(declaration.type) || typeof declaration[callback] !== 'function' || excluded) {
    throw runnerErrors.refusalError({ code: runnerErrors.codes.propertyNotLoadable, message: 'The property must have an admitted loader for the requested mode.' });
  }
  return { ...loaded, declaration };
}

function prepareLoader({ request, packageRoot = runnerRoot }) {
  const loaded = validateLoader({ request, packageRoot });
  return { ...loaded, ...prepareInputs({ request, loaded, declarations: (loaded.trigger ?? loaded.action).props, requireRequired: false }) };
}

function withDefaults({ declarations, props }) {
  const filled = { ...props };
  for (const [name, declaration] of Object.entries(declarations)) {
    if (!Object.hasOwn(filled, name) && declaration.type !== 'FILE' && declaration.defaultValue !== undefined) filled[name] = declaration.defaultValue;
  }
  return filled;
}

function exportActions({ packageRoot = runnerRoot, repositoryRoot = resolve(runnerRoot, '../..') } = {}) {
  verifyVersions({ packageRoot, repositoryRoot });
  return entries.map((entry) => {
    const loaded = loadAction({ ...entry, packageRoot });
    return {
      piece: entry.piece,
      version: entry.version,
      action: entry.action,
      id: camelToSnake({ name: entry.action }),
      display_name: loaded.action.displayName,
      description: loaded.action.description,
      auth_kinds: authKinds({ piece: loaded.piece }),
      auth: exportAuth({ piece: loaded.piece, authType: entry.authType }),
      props: exportProps({ declarations: loaded.action.props }),
    };
  });
}

function exportTriggers({ packageRoot = runnerRoot, repositoryRoot = resolve(runnerRoot, '../..') } = {}) {
  return runnerTriggerCatalog.exportTriggers({ entries, loadPiece, exportProps, exportAuth, verifyVersions, packageRoot, repositoryRoot });
}

function verifyVersions({ packageRoot = runnerRoot, repositoryRoot = resolve(runnerRoot, '../..') } = {}) {
  const manifest = readJson({ path: join(packageRoot, 'package.json') });
  const lock = readJson({ path: join(packageRoot, 'package-lock.json') });
  const pins = entries.map((entry) => ({ name: entry.piece, version: entry.version, source: `packages/pieces/community/${entry.forkDirectory}/package.json` }));
  for (const pin of pins) {
    const fork = readJson({ path: join(repositoryRoot, pin.source) });
    if (fork.version !== pin.version || manifest.dependencies?.[pin.name] !== pin.version
      || lock.packages?.[`node_modules/${pin.name}`]?.version !== pin.version
      || lock.packages?.['']?.dependencies?.[pin.name] !== pin.version) {
      throw versionMismatch();
    }
  }
  for (const pin of pins) {
    const installed = readJson({ path: join(packageRoot, 'node_modules', pin.name, 'package.json') });
    if (installed.version !== pin.version) throw versionMismatch();
  }
}

function camelToSnake({ name }) {
  return name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function buildAuth({ authType, auth, piece, admittedAuthType }) {
  const type = { API_KEY: 'SECRET_TEXT', SECRET_TEXT: 'SECRET_TEXT', BASIC: 'BASIC_AUTH', OAUTH2: 'OAUTH2', CUSTOM_AUTH: 'CUSTOM_AUTH' }[authType];
  const declaration = authDeclarations({ piece, authType: admittedAuthType }).find((candidate) => candidate.type === type);
  if (!type || !declaration) {
    throw refusal({ code: 'AUTH_TYPE_MISMATCH', message: 'The auth type does not match a kind declared by the piece.' });
  }
  if (!isRecord(auth)) throw invalidAuth();
  if (type === 'SECRET_TEXT') {
    const secretText = auth.apiKey ?? auth.secret_text;
    if (!nonemptyString(secretText)) throw invalidAuth();
    return { type, secret_text: secretText };
  }
  if (type === 'BASIC_AUTH') {
    if (typeof auth.username !== 'string' || typeof auth.password !== 'string') throw invalidAuth();
    return { type, username: auth.username, password: auth.password };
  }
  if (type === 'CUSTOM_AUTH') {
    validateAuthProps({ declarations: declaration.props, props: auth.props });
    return { type, props: { ...auth.props } };
  }
  const data = auth.raw ?? auth.data ?? {};
  if (!nonemptyString(auth.access_token) || !isRecord(data)) throw invalidAuth();
  if (declaration.props !== undefined) {
    if (auth.props !== undefined && !isRecord(auth.props)) throw invalidAuth();
    const props = withDefaults({ declarations: declaration.props, props: auth.props ?? {} });
    validateAuthProps({ declarations: declaration.props, props });
    return { type, access_token: auth.access_token, data, props };
  }
  if (auth.props !== undefined) validateAuthProps({ declarations: {}, props: auth.props });
  return { type, access_token: auth.access_token, data };
}

function authKinds({ piece }) {
  return (Array.isArray(piece.auth) ? piece.auth : [piece.auth]).filter(Boolean).map((declaration) => declaration.type);
}

function authDeclarations({ piece, authType }) {
  const declarations = (Array.isArray(piece.auth) ? piece.auth : [piece.auth]).filter(Boolean);
  const admitted = authType === undefined ? declarations : declarations.filter((declaration) => declaration.type === authType);
  if (admitted.length !== 1) {
    throw refusal({ code: 'AUTH_TYPE_MISMATCH', message: 'The allowlist must admit exactly one declared auth type.' });
  }
  return admitted;
}

function exportAuth({ piece, authType }) {
  const [declaration] = authDeclarations({ piece, authType });
  return { kind: declaration.type, props: declaration.type === 'CUSTOM_AUTH' || (declaration.type === 'OAUTH2' && declaration.props !== undefined) ? exportProps({ declarations: declaration.props }) : {} };
}

function validateAuthProps({ declarations, props }) {
  if (!isRecord(declarations) || !isRecord(props)) throw invalidAuth();
  if (Object.keys(props).some((name) => !Object.hasOwn(declarations, name))) throw invalidAuth();
  for (const [name, declaration] of Object.entries(declarations)) {
    if (!Object.hasOwn(props, name)) {
      if (declaration.required) throw invalidAuth();
      continue;
    }
    const value = props[name];
    if (['SHORT_TEXT', 'SECRET_TEXT'].includes(declaration.type)) {
      if (!nonemptyString(value) || value.length > 4096) throw invalidAuth();
    } else if (declaration.type === 'LONG_TEXT') {
      if (!nonemptyString(value)) throw invalidAuth();
    } else if (declaration.type === 'NUMBER') {
      if (typeof value !== 'number' || !Number.isFinite(value)) throw invalidAuth();
    } else if (declaration.type === 'CHECKBOX') {
      if (typeof value !== 'boolean') throw invalidAuth();
    } else if (declaration.type === 'STATIC_DROPDOWN') {
      if (!declaration.options?.options?.some((option) => isDeepStrictEqual(option.value, value))) throw invalidAuth();
    } else if (declaration.type === 'STATIC_MULTI_SELECT_DROPDOWN') {
      if (!Array.isArray(value) || ![...value].every((selected) => declaration.options?.options?.some((option) => isDeepStrictEqual(option.value, selected)))) throw invalidAuth();
    } else {
      throw invalidAuth();
    }
  }
}

function validateProps({ declarations, props, requireRequired = true }) {
  if (!isRecord(props)) throw refusal({ code: 'INVALID_PROPS', message: 'Props must be an object.' });
  for (const name of Object.keys(props)) {
    if (!Object.hasOwn(declarations, name)) {
      throw refusal({ code: 'UNDECLARED_PROP', message: 'The action received an undeclared prop.' });
    }
  }
  for (const [name, declaration] of Object.entries(declarations)) {
    const supplied = Object.hasOwn(props, name);
    if (supplied && declaration.type === 'FILE' && !isFileValue(props[name])) {
      throw refusal({ code: 'FILE_PROP_REFUSED', message: runnerErrors.fileForm });
    }
    const value = props[name];
    if (requireRequired && declaration.required && (!supplied || value === null || value === undefined || value === '')) {
      throw refusal({ code: 'MISSING_REQUIRED_PROP', message: 'A required action prop is missing.' });
    }
    if (supplied && declaration.type === 'ARRAY' && value !== null && value !== undefined) {
      if (!Array.isArray(value)) throw refusal({ code: 'INVALID_PROPS', message: 'Array props must be arrays.' });
      if (declaration.properties) {
        for (const item of value) validateProps({ declarations: declaration.properties, props: item, requireRequired });
      }
    }
  }
}

function exportProps({ declarations }) {
  return Object.fromEntries(Object.entries(declarations).map(([name, declaration]) => [name, {
    type: declaration.type,
    required: declaration.required,
    description: declaration.description ?? '',
    display_name: declaration.displayName,
    ...exportDefault({ value: declaration.defaultValue }),
    ...(['STATIC_DROPDOWN', 'STATIC_MULTI_SELECT_DROPDOWN'].includes(declaration.type)
      ? { options: declaration.options.options.map(({ label, value }) => ({ label, value })) } : {}),
    ...(['DROPDOWN', 'MULTI_SELECT_DROPDOWN', 'DYNAMIC'].includes(declaration.type)
      ? { refreshers: [...(declaration.refreshers ?? [])] } : {}),
    ...(['DROPDOWN', 'MULTI_SELECT_DROPDOWN'].includes(declaration.type)
      ? { refresh_on_search: declaration.refreshOnSearch ?? false } : {}),
    ...(declaration.properties ? { properties: exportProps({ declarations: declaration.properties }) } : {}),
  }]));
}

function exportDefault({ value }) {
  if (value === undefined) return {};
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) return {};
    const decoded = JSON.parse(encoded);
    return isDeepStrictEqual(value, decoded) ? { default: decoded } : {};
  } catch {
    return {};
  }
}

function refusal({ code, message }) {
  const error = new Error(message);
  error.name = 'RunnerRefusal';
  error.code = code;
  return error;
}

function invalidAuth() {
  return refusal({ code: 'INVALID_AUTH', message: 'The auth value does not have the required credential fields.' });
}

function versionMismatch() {
  return refusal({ code: 'VERSION_MISMATCH', message: 'Runner, lockfile, installed package and fork versions must match.' });
}

function readJson({ path }) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonemptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function dependencyVersion({ manifest, name }) {
  const version = manifest.dependencies?.[name];
  if (!nonemptyString(version)) throw versionMismatch();
  return version;
}

const runnerRoot = dirname(fileURLToPath(import.meta.url));
const runnerManifest = readJson({ path: join(runnerRoot, 'package.json') });
const entries = Object.freeze([
  // BEGIN GENERATED PIECES (sync-pieces.mjs)
  { piece: '@activepieces/piece-slack', action: 'getChannelHistory', exportName: 'slack', forkDirectory: 'slack', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-slack', action: 'slack_list_channels', exportName: 'slack', forkDirectory: 'slack', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-slack', action: 'get-message', exportName: 'slack', forkDirectory: 'slack', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-slack', action: 'slack_get_thread_replies', exportName: 'slack', forkDirectory: 'slack', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-slack', action: 'slack_find_channel', exportName: 'slack', forkDirectory: 'slack', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-slack', action: 'slack_get_channel_info', exportName: 'slack', forkDirectory: 'slack', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-discord', action: 'sendMessageWithBot', exportName: 'discord', forkDirectory: 'discord' },
  { piece: '@activepieces/piece-discord', action: 'discord_list_messages', exportName: 'discord', forkDirectory: 'discord' },
  { piece: '@activepieces/piece-discord', action: 'discord_find_member', exportName: 'discord', forkDirectory: 'discord' },
  { piece: '@activepieces/piece-google-sheets', action: 'get-many-rows', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'find_rows', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'find_row_by_num', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'insert_row', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'google-sheets-insert-multiple-rows', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'update_row', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'delete_row', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'clear-rows', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'find_spreadsheets', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'sheets_get_spreadsheet', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-sheets', action: 'sheets_get_values', exportName: 'googleSheets', forkDirectory: 'google-sheets', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-calendar', action: 'google_calendar_find_busy_free_periods', exportName: 'googleCalendar', forkDirectory: 'google-calendar', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-calendar', action: 'google_calendar_get_events', exportName: 'googleCalendar', forkDirectory: 'google-calendar', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-calendar', action: 'google_calendar_get_event_by_id', exportName: 'googleCalendar', forkDirectory: 'google-calendar', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-calendar', action: 'create_google_calendar_event', exportName: 'googleCalendar', forkDirectory: 'google-calendar', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-calendar', action: 'update_event', exportName: 'googleCalendar', forkDirectory: 'google-calendar', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-calendar', action: 'google_calendar_list_calendars', exportName: 'googleCalendar', forkDirectory: 'google-calendar', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-calendar', action: 'google_calendar_find_free_slots', exportName: 'googleCalendar', forkDirectory: 'google-calendar', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-drive', action: 'search-folder', exportName: 'googleDrive', forkDirectory: 'google-drive', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-drive', action: 'create_new_gdrive_folder', exportName: 'googleDrive', forkDirectory: 'google-drive', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-drive', action: 'create_new_gdrive_file', exportName: 'googleDrive', forkDirectory: 'google-drive', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-drive', action: 'upload_gdrive_file', exportName: 'googleDrive', forkDirectory: 'google-drive', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-drive', action: 'drive_get_file', exportName: 'googleDrive', forkDirectory: 'google-drive', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-drive', action: 'drive_search_files', exportName: 'googleDrive', forkDirectory: 'google-drive', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-google-drive', action: 'drive_list_shared_drives', exportName: 'googleDrive', forkDirectory: 'google-drive', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_send_email', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_reply_to_message', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_forward_message', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_search_messages', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_list_messages', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_get_message', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_create_draft', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_send_draft', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_list_mail_folders', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook', action: 'outlook_list_message_attachments', exportName: 'microsoftOutlook', forkDirectory: 'microsoft-outlook' },
  { piece: '@activepieces/piece-microsoft-outlook-calendar', action: 'list_events', exportName: 'microsoftOutlookCalendar', forkDirectory: 'microsoft-outlook-calendar' },
  { piece: '@activepieces/piece-microsoft-outlook-calendar', action: 'create_event', exportName: 'microsoftOutlookCalendar', forkDirectory: 'microsoft-outlook-calendar' },
  { piece: '@activepieces/piece-microsoft-teams', action: 'microsoft_teams_send_channel_message', exportName: 'microsoftTeams', forkDirectory: 'microsoft-teams' },
  { piece: '@activepieces/piece-microsoft-teams', action: 'microsoft_teams_reply_to_channel_message', exportName: 'microsoftTeams', forkDirectory: 'microsoft-teams' },
  { piece: '@activepieces/piece-microsoft-teams', action: 'microsoft_teams_send_chat_message', exportName: 'microsoftTeams', forkDirectory: 'microsoft-teams' },
  { piece: '@activepieces/piece-microsoft-teams', action: 'microsoft_teams_find_channel', exportName: 'microsoftTeams', forkDirectory: 'microsoft-teams' },
  { piece: '@activepieces/piece-microsoft-teams', action: 'microsoft_teams_get_channel_message', exportName: 'microsoftTeams', forkDirectory: 'microsoft-teams' },
  { piece: '@activepieces/piece-microsoft-teams', action: 'microsoft_teams_get_chat_message', exportName: 'microsoftTeams', forkDirectory: 'microsoft-teams' },
  { piece: '@activepieces/piece-microsoft-teams', action: 'microsoft_teams_find_team_member', exportName: 'microsoftTeams', forkDirectory: 'microsoft-teams' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'get_workbooks', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'get_worksheets', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'get_worksheet_rows', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'append_row', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'append_multiple_rows', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'update_row', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'find_row', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-excel-365', action: 'get_range', exportName: 'microsoftExcel', forkDirectory: 'microsoft-excel-365' },
  { piece: '@activepieces/piece-microsoft-onedrive', action: 'onedrive_search_items', exportName: 'microsoftOneDrive', forkDirectory: 'microsoft-onedrive' },
  { piece: '@activepieces/piece-microsoft-onedrive', action: 'onedrive_list_folder_children', exportName: 'microsoftOneDrive', forkDirectory: 'microsoft-onedrive' },
  { piece: '@activepieces/piece-microsoft-onedrive', action: 'onedrive_get_item', exportName: 'microsoftOneDrive', forkDirectory: 'microsoft-onedrive' },
  { piece: '@activepieces/piece-microsoft-onedrive', action: 'onedrive_create_folder', exportName: 'microsoftOneDrive', forkDirectory: 'microsoft-onedrive' },
  { piece: '@activepieces/piece-microsoft-onedrive', action: 'onedrive_create_text_file', exportName: 'microsoftOneDrive', forkDirectory: 'microsoft-onedrive' },
  { piece: '@activepieces/piece-microsoft-onedrive', action: 'onedrive_move_item', exportName: 'microsoftOneDrive', forkDirectory: 'microsoft-onedrive' },
  { piece: '@activepieces/piece-microsoft-onedrive', action: 'onedrive_list_drives', exportName: 'microsoftOneDrive', forkDirectory: 'microsoft-onedrive' },
  { piece: '@activepieces/piece-microsoft-sharepoint', action: 'microsoft_sharepoint_find_site', exportName: 'microsoftSharePoint', forkDirectory: 'microsoft-sharepoint' },
  { piece: '@activepieces/piece-microsoft-sharepoint', action: 'microsoft_sharepoint_get_folder_contents', exportName: 'microsoftSharePoint', forkDirectory: 'microsoft-sharepoint' },
  { piece: '@activepieces/piece-microsoft-sharepoint', action: 'microsoft_sharepoint_find_file', exportName: 'microsoftSharePoint', forkDirectory: 'microsoft-sharepoint' },
  { piece: '@activepieces/piece-microsoft-sharepoint', action: 'microsoft_sharepoint_search_list_item', exportName: 'microsoftSharePoint', forkDirectory: 'microsoft-sharepoint' },
  { piece: '@activepieces/piece-microsoft-sharepoint', action: 'microsoft_sharepoint_create_folder', exportName: 'microsoftSharePoint', forkDirectory: 'microsoft-sharepoint' },
  { piece: '@activepieces/piece-microsoft-sharepoint', action: 'microsoft_sharepoint_create_list_item', exportName: 'microsoftSharePoint', forkDirectory: 'microsoft-sharepoint' },
  { piece: '@activepieces/piece-service-now', action: 'create_record', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'get_record', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'find_record', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'update_record', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'add_comment', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'resolve_incident', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'count_records', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'search_knowledge_articles', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'get_knowledge_article', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-service-now', action: 'get_catalog_item', exportName: 'serviceNow', forkDirectory: 'service-now' },
  { piece: '@activepieces/piece-docusign', action: 'getEnvelope', exportName: 'docusign', forkDirectory: 'docusign' },
  { piece: '@activepieces/piece-docusign', action: 'listEnvelopes', exportName: 'docusign', forkDirectory: 'docusign' },
  { piece: '@activepieces/piece-docusign', action: 'listTemplates', exportName: 'docusign', forkDirectory: 'docusign' },
  { piece: '@activepieces/piece-docusign', action: 'findEnvelopeRecipients', exportName: 'docusign', forkDirectory: 'docusign' },
  { piece: '@activepieces/piece-shippo', action: 'create_order', exportName: 'shippo', forkDirectory: 'shippo' },
  { piece: '@activepieces/piece-shippo', action: 'find_order', exportName: 'shippo', forkDirectory: 'shippo' },
  { piece: '@activepieces/piece-shippo', action: 'find_shipping_label', exportName: 'shippo', forkDirectory: 'shippo' },
  { piece: '@activepieces/piece-quickbooks', action: 'find_invoice', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'find_customer', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'find_payment', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'find_vendor', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'find_account', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'read_aging_report', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'create_invoice', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'create_bill', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'create_vendor', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'record_payment', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks', action: 'record_bill_payment', exportName: 'quickbooks', forkDirectory: 'quickbooks' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'find_invoice', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'find_customer', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'find_payment', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'find_vendor', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'find_account', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'read_aging_report', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'create_invoice', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'create_bill', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'create_vendor', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'record_payment', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-quickbooks-sandbox', action: 'record_bill_payment', exportName: 'quickbooksSandbox', forkDirectory: 'quickbooks-sandbox' },
  { piece: '@activepieces/piece-xero', action: 'xero_find_contact', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_find_invoice', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_get_invoice', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_search_invoices', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_search_payments', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_get_aged_receivables', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_get_aged_payables', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_list_accounts', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_list_organisations', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_create_contact', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_create_invoice', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_create_bill', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_create_payment', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_get_contact', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-xero', action: 'xero_get_organisation', exportName: 'xero', forkDirectory: 'xero' },
  { piece: '@activepieces/piece-microsoft-dynamics-365-business-central', action: 'get-record', exportName: 'microsoftDynamics365BusinessCentral', forkDirectory: 'microsoft-dynamics-365-business-central' },
  { piece: '@activepieces/piece-microsoft-dynamics-365-business-central', action: 'search-records', exportName: 'microsoftDynamics365BusinessCentral', forkDirectory: 'microsoft-dynamics-365-business-central' },
  { piece: '@activepieces/piece-microsoft-dynamics-365-business-central', action: 'create-record', exportName: 'microsoftDynamics365BusinessCentral', forkDirectory: 'microsoft-dynamics-365-business-central' },
  { piece: '@activepieces/piece-microsoft-dynamics-365-business-central', action: 'update-record', exportName: 'microsoftDynamics365BusinessCentral', forkDirectory: 'microsoft-dynamics-365-business-central' },
  { piece: '@activepieces/piece-shopify', action: 'get_order', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'search_orders', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'list_order_fulfillment_orders', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'get_fulfillment_order', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'create_fulfillment', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'update_fulfillment_tracking', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'list_locations', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'list_inventory_levels', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'get_inventory_item', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'adjust_inventory_quantities', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'get_product', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'search_products', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'get_fulfillment_details', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'search_customers', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'get_customer_profile', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-shopify', action: 'list_order_fulfillments', exportName: 'shopify', forkDirectory: 'shopify', authType: 'OAUTH2' },
  { piece: '@activepieces/piece-onfleet', action: 'create_task', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-onfleet', action: 'get_task', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-onfleet', action: 'get_tasks', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-onfleet', action: 'update_task', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-onfleet', action: 'complete_task', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-onfleet', action: 'get_worker', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-onfleet', action: 'get_teams', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-onfleet', action: 'get_hubs', exportName: 'onfleet', forkDirectory: 'onfleet' },
  { piece: '@activepieces/piece-stripe', action: 'get_customer', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'search_customers', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'list_customers', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'get_invoice', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'list_invoices', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'list_subscriptions', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'retrieve_balance', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'create_customer_ai', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-stripe', action: 'create_invoice_ai', exportName: 'stripe', forkDirectory: 'stripe' },
  { piece: '@activepieces/piece-linear', action: 'linear_issue_get', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-linear', action: 'linear_issues_list', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-linear', action: 'linear_issues_search', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-linear', action: 'linear_teams_list', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-linear', action: 'linear_workflow_states_list', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-linear', action: 'linear_issue_create', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-linear', action: 'linear_issue_update', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-linear', action: 'linear_comment_create', exportName: 'linear', forkDirectory: 'linear' },
  { piece: '@activepieces/piece-airtable', action: 'list_bases', exportName: 'airtable', forkDirectory: 'airtable' },
  { piece: '@activepieces/piece-airtable', action: 'get_base_schema_ai', exportName: 'airtable', forkDirectory: 'airtable' },
  { piece: '@activepieces/piece-airtable', action: 'list_records', exportName: 'airtable', forkDirectory: 'airtable' },
  { piece: '@activepieces/piece-airtable', action: 'search_records', exportName: 'airtable', forkDirectory: 'airtable' },
  { piece: '@activepieces/piece-airtable', action: 'get_record', exportName: 'airtable', forkDirectory: 'airtable' },
  { piece: '@activepieces/piece-airtable', action: 'create_record_ai', exportName: 'airtable', forkDirectory: 'airtable' },
  { piece: '@activepieces/piece-airtable', action: 'update_record_ai', exportName: 'airtable', forkDirectory: 'airtable' },
  { piece: '@activepieces/piece-jira-cloud', action: 'list_projects', exportName: 'jiraCloud', forkDirectory: 'jira-cloud' },
  { piece: '@activepieces/piece-jira-cloud', action: 'search_issues_by_jql', exportName: 'jiraCloud', forkDirectory: 'jira-cloud' },
  { piece: '@activepieces/piece-jira-cloud', action: 'fetch_issue', exportName: 'jiraCloud', forkDirectory: 'jira-cloud' },
  { piece: '@activepieces/piece-jira-cloud', action: 'list_comments', exportName: 'jiraCloud', forkDirectory: 'jira-cloud' },
  { piece: '@activepieces/piece-jira-cloud', action: 'create_issue_with_fields', exportName: 'jiraCloud', forkDirectory: 'jira-cloud' },
  { piece: '@activepieces/piece-jira-cloud', action: 'edit_issue', exportName: 'jiraCloud', forkDirectory: 'jira-cloud' },
  { piece: '@activepieces/piece-jira-cloud', action: 'add_comment', exportName: 'jiraCloud', forkDirectory: 'jira-cloud' },
  { piece: '@activepieces/piece-hubspot', action: 'search_objects', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'find-contact', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'get-contact', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'get-deal', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'get-company', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'create-contact', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'update-contact', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'create-deal', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-hubspot', action: 'create_note', exportName: 'hubspot', forkDirectory: 'hubspot', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-zendesk', action: 'zendesk_list_tickets', exportName: 'zendesk', forkDirectory: 'zendesk', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-zendesk', action: 'zendesk_get_ticket', exportName: 'zendesk', forkDirectory: 'zendesk', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-zendesk', action: 'zendesk_search', exportName: 'zendesk', forkDirectory: 'zendesk', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-zendesk', action: 'zendesk_list_ticket_comments', exportName: 'zendesk', forkDirectory: 'zendesk', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-zendesk', action: 'zendesk_create_ticket', exportName: 'zendesk', forkDirectory: 'zendesk', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-zendesk', action: 'zendesk_update_ticket', exportName: 'zendesk', forkDirectory: 'zendesk', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-zendesk', action: 'zendesk_add_ticket_comment', exportName: 'zendesk', forkDirectory: 'zendesk', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-intercom', action: 'find-user', exportName: 'intercom', forkDirectory: 'intercom', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-intercom', action: 'find-company', exportName: 'intercom', forkDirectory: 'intercom', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-intercom', action: 'find-conversation', exportName: 'intercom', forkDirectory: 'intercom', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-intercom', action: 'get-conversation', exportName: 'intercom', forkDirectory: 'intercom', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-intercom', action: 'create-or-update-user', exportName: 'intercom', forkDirectory: 'intercom', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-intercom', action: 'replyToConversation', exportName: 'intercom', forkDirectory: 'intercom', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-intercom', action: 'addNoteToConversation', exportName: 'intercom', forkDirectory: 'intercom', authType: 'CUSTOM_AUTH' },
  { piece: '@activepieces/piece-twilio', action: 'get_message', exportName: 'twilio', forkDirectory: 'twilio' },
  { piece: '@activepieces/piece-twilio', action: 'phone_number_lookup', exportName: 'twilio', forkDirectory: 'twilio' },
  { piece: '@activepieces/piece-twilio', action: 'send_sms', exportName: 'twilio', forkDirectory: 'twilio' },
  { piece: '@activepieces/piece-twilio', action: 'make_call', exportName: 'twilio', forkDirectory: 'twilio' },
  { piece: '@activepieces/piece-sendgrid', action: 'find_list_by_name', exportName: 'sendgrid', forkDirectory: 'sendgrid', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-sendgrid', action: 'check_global_suppression', exportName: 'sendgrid', forkDirectory: 'sendgrid', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-sendgrid', action: 'send_email', exportName: 'sendgrid', forkDirectory: 'sendgrid', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-sendgrid', action: 'send_dynamic_template', exportName: 'sendgrid', forkDirectory: 'sendgrid', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-sendgrid', action: 'create_or_update_contact', exportName: 'sendgrid', forkDirectory: 'sendgrid', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-sendgrid', action: 'add_to_global_suppression', exportName: 'sendgrid', forkDirectory: 'sendgrid', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-resend', action: 'list_emails', exportName: 'resend', forkDirectory: 'resend' },
  { piece: '@activepieces/piece-resend', action: 'get_email_status', exportName: 'resend', forkDirectory: 'resend' },
  { piece: '@activepieces/piece-resend', action: 'list_audiences', exportName: 'resend', forkDirectory: 'resend' },
  { piece: '@activepieces/piece-resend', action: 'get_contact', exportName: 'resend', forkDirectory: 'resend' },
  { piece: '@activepieces/piece-resend', action: 'send_email', exportName: 'resend', forkDirectory: 'resend' },
  { piece: '@activepieces/piece-resend', action: 'create_contact', exportName: 'resend', forkDirectory: 'resend' },
  { piece: '@activepieces/piece-monday', action: 'monday_list_boards', exportName: 'monday', forkDirectory: 'monday' },
  { piece: '@activepieces/piece-monday', action: 'monday_list_board_items', exportName: 'monday', forkDirectory: 'monday' },
  { piece: '@activepieces/piece-monday', action: 'monday_get_items', exportName: 'monday', forkDirectory: 'monday' },
  { piece: '@activepieces/piece-monday', action: 'monday_create_board_item', exportName: 'monday', forkDirectory: 'monday' },
  { piece: '@activepieces/piece-monday', action: 'monday_change_simple_column_value', exportName: 'monday', forkDirectory: 'monday' },
  { piece: '@activepieces/piece-monday', action: 'monday_post_item_update', exportName: 'monday', forkDirectory: 'monday' },
  { piece: '@activepieces/piece-calendly', action: 'list_event_types', exportName: 'calendly', forkDirectory: 'calendly' },
  { piece: '@activepieces/piece-calendly', action: 'list_scheduled_events', exportName: 'calendly', forkDirectory: 'calendly' },
  { piece: '@activepieces/piece-calendly', action: 'get_scheduled_event', exportName: 'calendly', forkDirectory: 'calendly' },
  { piece: '@activepieces/piece-calendly', action: 'find_invitee_bookings', exportName: 'calendly', forkDirectory: 'calendly' },
  { piece: '@activepieces/piece-calendly', action: 'create_scheduling_link', exportName: 'calendly', forkDirectory: 'calendly' },
  { piece: '@activepieces/piece-calendly', action: 'cancel_scheduled_event', exportName: 'calendly', forkDirectory: 'calendly' },
  { piece: '@activepieces/piece-attio', action: 'attio_list_objects', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-attio', action: 'attio_query_records', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-attio', action: 'attio_search_records', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-attio', action: 'attio_get_record', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-attio', action: 'attio_get_note', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-attio', action: 'attio_create_record', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-attio', action: 'attio_update_record', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-attio', action: 'attio_create_note', exportName: 'attio', forkDirectory: 'attio' },
  { piece: '@activepieces/piece-klaviyo', action: 'findProfileByEmailPhone', exportName: 'klaviyo', forkDirectory: 'klaviyo', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-klaviyo', action: 'findListByName', exportName: 'klaviyo', forkDirectory: 'klaviyo', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-klaviyo', action: 'createProfile', exportName: 'klaviyo', forkDirectory: 'klaviyo', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-klaviyo', action: 'updateProfile', exportName: 'klaviyo', forkDirectory: 'klaviyo', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-klaviyo', action: 'createList', exportName: 'klaviyo', forkDirectory: 'klaviyo', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-klaviyo', action: 'addProfileToList', exportName: 'klaviyo', forkDirectory: 'klaviyo', authType: 'SECRET_TEXT' },
  { piece: '@activepieces/piece-supabase', action: 'list_tables', exportName: 'supabase', forkDirectory: 'supabase' },
  { piece: '@activepieces/piece-supabase', action: 'get_table_schema', exportName: 'supabase', forkDirectory: 'supabase' },
  { piece: '@activepieces/piece-supabase', action: 'search_rows', exportName: 'supabase', forkDirectory: 'supabase' },
  { piece: '@activepieces/piece-supabase', action: 'get_user', exportName: 'supabase', forkDirectory: 'supabase' },
  { piece: '@activepieces/piece-supabase', action: 'create_row', exportName: 'supabase', forkDirectory: 'supabase' },
  { piece: '@activepieces/piece-supabase', action: 'update_row', exportName: 'supabase', forkDirectory: 'supabase' },
  { piece: '@activepieces/piece-supabase', action: 'create_user', exportName: 'supabase', forkDirectory: 'supabase' },
  { piece: '@activepieces/piece-trello', action: 'list_boards', exportName: 'trello', forkDirectory: 'trello' },
  { piece: '@activepieces/piece-trello', action: 'list_lists', exportName: 'trello', forkDirectory: 'trello' },
  { piece: '@activepieces/piece-trello', action: 'search_cards', exportName: 'trello', forkDirectory: 'trello' },
  { piece: '@activepieces/piece-trello', action: 'get_card_ai', exportName: 'trello', forkDirectory: 'trello' },
  { piece: '@activepieces/piece-trello', action: 'create_card_ai', exportName: 'trello', forkDirectory: 'trello' },
  { piece: '@activepieces/piece-trello', action: 'update_card_ai', exportName: 'trello', forkDirectory: 'trello' },
  { piece: '@activepieces/piece-trello', action: 'add_comment_to_card', exportName: 'trello', forkDirectory: 'trello' },
  { piece: '@activepieces/piece-pagerduty', action: 'list_incidents', exportName: 'pagerduty', forkDirectory: 'pagerduty' },
  { piece: '@activepieces/piece-pagerduty', action: 'get_incident', exportName: 'pagerduty', forkDirectory: 'pagerduty' },
  { piece: '@activepieces/piece-pagerduty', action: 'create_incident', exportName: 'pagerduty', forkDirectory: 'pagerduty' },
  { piece: '@activepieces/piece-pagerduty', action: 'acknowledge_incident', exportName: 'pagerduty', forkDirectory: 'pagerduty' },
  { piece: '@activepieces/piece-pagerduty', action: 'resolve_incident', exportName: 'pagerduty', forkDirectory: 'pagerduty' },
  { piece: '@activepieces/piece-sendinblue', action: 'list_contacts', exportName: 'sendinblue', forkDirectory: 'sendinblue' },
  { piece: '@activepieces/piece-sendinblue', action: 'find_contact', exportName: 'sendinblue', forkDirectory: 'sendinblue' },
  { piece: '@activepieces/piece-sendinblue', action: 'get_company', exportName: 'sendinblue', forkDirectory: 'sendinblue' },
  { piece: '@activepieces/piece-sendinblue', action: 'create_or_update_contact', exportName: 'sendinblue', forkDirectory: 'sendinblue' },
  { piece: '@activepieces/piece-sendinblue', action: 'create_company', exportName: 'sendinblue', forkDirectory: 'sendinblue' },
  { piece: '@activepieces/piece-sendinblue', action: 'send_transactional_email', exportName: 'sendinblue', forkDirectory: 'sendinblue' },
  { piece: '@activepieces/piece-posthog', action: 'list_persons', exportName: 'posthog', forkDirectory: 'posthog' },
  { piece: '@activepieces/piece-posthog', action: 'get_feature_flags', exportName: 'posthog', forkDirectory: 'posthog' },
  { piece: '@activepieces/piece-posthog', action: 'create_event', exportName: 'posthog', forkDirectory: 'posthog' },
  { piece: '@activepieces/piece-posthog', action: 'create_project', exportName: 'posthog', forkDirectory: 'posthog' },
  { piece: '@activepieces/piece-front', action: 'findConversation', exportName: 'front', forkDirectory: 'front' },
  { piece: '@activepieces/piece-front', action: 'findAccount', exportName: 'front', forkDirectory: 'front' },
  { piece: '@activepieces/piece-front', action: 'createContact', exportName: 'front', forkDirectory: 'front' },
  { piece: '@activepieces/piece-front', action: 'addComment', exportName: 'front', forkDirectory: 'front' },
  { piece: '@activepieces/piece-front', action: 'sendReply', exportName: 'front', forkDirectory: 'front' },
  { piece: '@activepieces/piece-front', action: 'updateConversation', exportName: 'front', forkDirectory: 'front' },
  { piece: '@activepieces/piece-whatsapp', action: 'list_phone_numbers', exportName: 'whatsapp', forkDirectory: 'whatsapp' },
  { piece: '@activepieces/piece-whatsapp', action: 'list_message_templates', exportName: 'whatsapp', forkDirectory: 'whatsapp' },
  { piece: '@activepieces/piece-whatsapp', action: 'sendMessage', exportName: 'whatsapp', forkDirectory: 'whatsapp' },
  { piece: '@activepieces/piece-whatsapp', action: 'send_template', exportName: 'whatsapp', forkDirectory: 'whatsapp' },
  { piece: '@activepieces/piece-whatsapp', action: 'mark_message_as_read', exportName: 'whatsapp', forkDirectory: 'whatsapp' },
  { piece: '@activepieces/piece-woocommerce', action: 'list_orders', exportName: 'woocommerce', forkDirectory: 'woocommerce' },
  { piece: '@activepieces/piece-woocommerce', action: 'get_order', exportName: 'woocommerce', forkDirectory: 'woocommerce' },
  { piece: '@activepieces/piece-woocommerce', action: 'create_order', exportName: 'woocommerce', forkDirectory: 'woocommerce' },
  { piece: '@activepieces/piece-woocommerce', action: 'update_order', exportName: 'woocommerce', forkDirectory: 'woocommerce' },
  { piece: '@activepieces/piece-woocommerce', action: 'list_customers', exportName: 'woocommerce', forkDirectory: 'woocommerce' },
  { piece: '@activepieces/piece-woocommerce', action: 'get_customer', exportName: 'woocommerce', forkDirectory: 'woocommerce' },
  { piece: '@activepieces/piece-woocommerce', action: 'list_products', exportName: 'woocommerce', forkDirectory: 'woocommerce' },
  { piece: '@activepieces/piece-cal-com', action: 'calcom_list_event_types', exportName: 'calcom', forkDirectory: 'cal-com' },
  { piece: '@activepieces/piece-cal-com', action: 'calcom_get_available_slots', exportName: 'calcom', forkDirectory: 'cal-com' },
  { piece: '@activepieces/piece-cal-com', action: 'calcom_list_bookings', exportName: 'calcom', forkDirectory: 'cal-com' },
  { piece: '@activepieces/piece-cal-com', action: 'calcom_get_booking', exportName: 'calcom', forkDirectory: 'cal-com' },
  { piece: '@activepieces/piece-cal-com', action: 'calcom_create_booking', exportName: 'calcom', forkDirectory: 'cal-com' },
  { piece: '@activepieces/piece-cal-com', action: 'calcom_cancel_booking', exportName: 'calcom', forkDirectory: 'cal-com' },
  { piece: '@activepieces/piece-coda', action: 'list_docs', exportName: 'coda', forkDirectory: 'coda' },
  { piece: '@activepieces/piece-coda', action: 'list_doc_tables', exportName: 'coda', forkDirectory: 'coda' },
  { piece: '@activepieces/piece-coda', action: 'list_rows', exportName: 'coda', forkDirectory: 'coda' },
  { piece: '@activepieces/piece-coda', action: 'get_row_by_id', exportName: 'coda', forkDirectory: 'coda' },
  { piece: '@activepieces/piece-coda', action: 'create_rows', exportName: 'coda', forkDirectory: 'coda' },
  { piece: '@activepieces/piece-coda', action: 'update_row_by_id', exportName: 'coda', forkDirectory: 'coda' },
  { piece: '@activepieces/piece-apollo', action: 'matchPerson', exportName: 'apollo', forkDirectory: 'apollo' },
  { piece: '@activepieces/piece-apollo', action: 'enrichCompany', exportName: 'apollo', forkDirectory: 'apollo' },
  { piece: '@activepieces/piece-apollo', action: 'newsArticlesSearch', exportName: 'apollo', forkDirectory: 'apollo' },
  { piece: '@activepieces/piece-apollo', action: 'organizationJobPostings', exportName: 'apollo', forkDirectory: 'apollo' },
  { piece: '@activepieces/piece-apollo', action: 'organizationSearch', exportName: 'apollo', forkDirectory: 'apollo' },
  { piece: '@activepieces/piece-apollo', action: 'peopleSearch', exportName: 'apollo', forkDirectory: 'apollo' },
  { piece: '@activepieces/piece-close', action: 'create_lead', exportName: 'close', forkDirectory: 'close' },
  { piece: '@activepieces/piece-close', action: 'create_contact', exportName: 'close', forkDirectory: 'close' },
  { piece: '@activepieces/piece-close', action: 'find_lead', exportName: 'close', forkDirectory: 'close' },
  { piece: '@activepieces/piece-close', action: 'create_opportunity', exportName: 'close', forkDirectory: 'close' },
  { piece: '@activepieces/piece-close', action: 'find_contact', exportName: 'close', forkDirectory: 'close' },
  { piece: '@activepieces/piece-salesloft', action: 'create_person', exportName: 'salesloft', forkDirectory: 'salesloft' },
  { piece: '@activepieces/piece-salesloft', action: 'update_person', exportName: 'salesloft', forkDirectory: 'salesloft' },
  { piece: '@activepieces/piece-salesloft', action: 'get_person', exportName: 'salesloft', forkDirectory: 'salesloft' },
  { piece: '@activepieces/piece-salesloft', action: 'list_people', exportName: 'salesloft', forkDirectory: 'salesloft' },
  { piece: '@activepieces/piece-salesloft', action: 'create_cadence_membership', exportName: 'salesloft', forkDirectory: 'salesloft' },
  { piece: '@activepieces/piece-salesloft', action: 'list_cadences', exportName: 'salesloft', forkDirectory: 'salesloft' },
  { piece: '@activepieces/piece-salesloft', action: 'create_note', exportName: 'salesloft', forkDirectory: 'salesloft' },
  { piece: '@activepieces/piece-pandadoc', action: 'createDocumentFromTemplate', exportName: 'pandadoc', forkDirectory: 'pandadoc' },
  { piece: '@activepieces/piece-pandadoc', action: 'createAttachment', exportName: 'pandadoc', forkDirectory: 'pandadoc' },
  { piece: '@activepieces/piece-pandadoc', action: 'createOrUpdateContact', exportName: 'pandadoc', forkDirectory: 'pandadoc' },
  { piece: '@activepieces/piece-pandadoc', action: 'findDocument', exportName: 'pandadoc', forkDirectory: 'pandadoc' },
  { piece: '@activepieces/piece-pandadoc', action: 'getDocumentAttachments', exportName: 'pandadoc', forkDirectory: 'pandadoc' },
  { piece: '@activepieces/piece-pandadoc', action: 'getDocumentDetails', exportName: 'pandadoc', forkDirectory: 'pandadoc' },
  { piece: '@activepieces/piece-pandadoc', action: 'downloadDocument', exportName: 'pandadoc', forkDirectory: 'pandadoc' },
  { piece: '@activepieces/piece-aircall', action: 'commentACall', exportName: 'aircall', forkDirectory: 'aircall' },
  { piece: '@activepieces/piece-aircall', action: 'createAContact', exportName: 'aircall', forkDirectory: 'aircall' },
  { piece: '@activepieces/piece-aircall', action: 'findCalls', exportName: 'aircall', forkDirectory: 'aircall' },
  { piece: '@activepieces/piece-aircall', action: 'findContact', exportName: 'aircall', forkDirectory: 'aircall' },
  { piece: '@activepieces/piece-aircall', action: 'getCall', exportName: 'aircall', forkDirectory: 'aircall' },
  { piece: '@activepieces/piece-aircall', action: 'tagACall', exportName: 'aircall', forkDirectory: 'aircall' },
  { piece: '@activepieces/piece-aircall', action: 'updateContact', exportName: 'aircall', forkDirectory: 'aircall' },
  { piece: '@activepieces/piece-crisp', action: 'add_note', exportName: 'crisp', forkDirectory: 'crisp' },
  { piece: '@activepieces/piece-crisp', action: 'create_conversation', exportName: 'crisp', forkDirectory: 'crisp' },
  { piece: '@activepieces/piece-crisp', action: 'create_update_contact', exportName: 'crisp', forkDirectory: 'crisp' },
  { piece: '@activepieces/piece-crisp', action: 'change_state', exportName: 'crisp', forkDirectory: 'crisp' },
  { piece: '@activepieces/piece-crisp', action: 'find_conversation', exportName: 'crisp', forkDirectory: 'crisp' },
  { piece: '@activepieces/piece-crisp', action: 'find_user_profile', exportName: 'crisp', forkDirectory: 'crisp' },
  { piece: '@activepieces/piece-postmark', action: 'send_email', exportName: 'postmark', forkDirectory: 'postmark' },
  { piece: '@activepieces/piece-postmark', action: 'send_email_with_template', exportName: 'postmark', forkDirectory: 'postmark' },
  { piece: '@activepieces/piece-postmark', action: 'get_email_bounces', exportName: 'postmark', forkDirectory: 'postmark' },
  { piece: '@activepieces/piece-postmark', action: 'get_delivery_stats', exportName: 'postmark', forkDirectory: 'postmark' },
  { piece: '@activepieces/piece-mailgun', action: 'send_email', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-mailgun', action: 'validate_email', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-mailgun', action: 'add_mailing_list_member', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-mailgun', action: 'get_events', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-mailgun', action: 'get_domain_stats', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-mailgun', action: 'list_bounces', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-mailgun', action: 'delete_bounces_bulk', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-mailgun', action: 'get_domain_health', exportName: 'mailgun', forkDirectory: 'mailgun' },
  { piece: '@activepieces/piece-firecrawl', action: 'scrape', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'extract', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'crawl', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'crawlResults', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'map', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'scrape_url', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'crawl_website', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'get_crawl_results', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'map_website', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'extract_data', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'batch_scrape', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'get_batch_scrape_results', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'get_batch_scrape_errors', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'cancel_batch_scrape', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'get_crawl_errors', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'cancel_crawl', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'list_active_crawls', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'search_web', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'start_agent', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-firecrawl', action: 'get_agent_status', exportName: 'firecrawl', forkDirectory: 'firecrawl' },
  { piece: '@activepieces/piece-tally', action: 'list_forms', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'create_form', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_form', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'update_form', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'delete_form', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'list_form_questions', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'list_submissions', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_submission', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'delete_submission', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_form_metrics', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_form_visit_analytics', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_form_submission_analytics', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_form_analytics_dimensions', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_form_drop_off_analytics', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'list_workspaces', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'create_workspace', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_workspace', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'rename_workspace', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'delete_workspace', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'list_workspace_folders', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'create_folder', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'rename_folder', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'delete_folder', exportName: 'tally', forkDirectory: 'tally' },
  { piece: '@activepieces/piece-tally', action: 'get_current_user', exportName: 'tally', forkDirectory: 'tally' },
  // END GENERATED PIECES (sync-pieces.mjs)
].map((entry) => Object.freeze({ ...entry, version: dependencyVersion({ manifest: runnerManifest, name: entry.piece }) })));

export const pieceCatalog = { entries, validateTuple, loadAction, prepare, validateTriggerTuple, loadTrigger, prepareTrigger, validateLoader, prepareLoader, exportProps, exportAuth, exportActions, exportTriggers, verifyVersions, camelToSnake };
