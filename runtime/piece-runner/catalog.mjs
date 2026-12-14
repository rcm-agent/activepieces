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
  const pins = [...new Map(entries.map((entry) => [entry.piece, { name: entry.piece, version: entry.version, source: `packages/pieces/community/${entry.forkDirectory}/package.json` }])).values()];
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
  { slug: 'slack', exportName: 'slack', authType: 'OAUTH2', actions: ['getChannelHistory', 'slack_list_channels', 'get-message', 'slack_get_thread_replies', 'slack_find_channel', 'slack_get_channel_info'] },
  { slug: 'discord', exportName: 'discord', actions: ['sendMessageWithBot', 'discord_list_messages', 'discord_find_member'] },
  { slug: 'google-sheets', exportName: 'googleSheets', authType: 'OAUTH2', actions: ['get-many-rows', 'find_rows', 'find_row_by_num', 'insert_row', 'google-sheets-insert-multiple-rows', 'update_row', 'delete_row', 'clear-rows', 'find_spreadsheets', 'sheets_get_spreadsheet', 'sheets_get_values'] },
  { slug: 'google-calendar', exportName: 'googleCalendar', authType: 'OAUTH2', actions: ['google_calendar_find_busy_free_periods', 'google_calendar_get_events', 'google_calendar_get_event_by_id', 'create_google_calendar_event', 'update_event', 'google_calendar_list_calendars', 'google_calendar_find_free_slots'] },
  { slug: 'google-drive', exportName: 'googleDrive', authType: 'OAUTH2', actions: ['search-folder', 'create_new_gdrive_folder', 'create_new_gdrive_file', 'upload_gdrive_file', 'drive_get_file', 'drive_search_files', 'drive_list_shared_drives'] },
  { slug: 'microsoft-outlook', exportName: 'microsoftOutlook', actions: ['outlook_send_email', 'outlook_reply_to_message', 'outlook_forward_message', 'outlook_search_messages', 'outlook_list_messages', 'outlook_get_message', 'outlook_create_draft', 'outlook_send_draft', 'outlook_list_mail_folders', 'outlook_list_message_attachments'] },
  { slug: 'microsoft-outlook-calendar', exportName: 'microsoftOutlookCalendar', actions: ['list_events', 'create_event'] },
  { slug: 'microsoft-teams', exportName: 'microsoftTeams', actions: ['microsoft_teams_send_channel_message', 'microsoft_teams_reply_to_channel_message', 'microsoft_teams_send_chat_message', 'microsoft_teams_find_channel', 'microsoft_teams_get_channel_message', 'microsoft_teams_get_chat_message', 'microsoft_teams_find_team_member'] },
  { slug: 'microsoft-excel-365', exportName: 'microsoftExcel', actions: ['get_workbooks', 'get_worksheets', 'get_worksheet_rows', 'append_row', 'append_multiple_rows', 'update_row', 'find_row', 'get_range'] },
  { slug: 'microsoft-onedrive', exportName: 'microsoftOneDrive', actions: ['onedrive_search_items', 'onedrive_list_folder_children', 'onedrive_get_item', 'onedrive_create_folder', 'onedrive_create_text_file', 'onedrive_move_item', 'onedrive_list_drives'] },
  { slug: 'microsoft-sharepoint', exportName: 'microsoftSharePoint', actions: ['microsoft_sharepoint_find_site', 'microsoft_sharepoint_get_folder_contents', 'microsoft_sharepoint_find_file', 'microsoft_sharepoint_search_list_item', 'microsoft_sharepoint_create_folder', 'microsoft_sharepoint_create_list_item'] },
  { slug: 'service-now', exportName: 'serviceNow', actions: ['create_record', 'get_record', 'find_record', 'update_record', 'add_comment', 'resolve_incident', 'count_records', 'search_knowledge_articles', 'get_knowledge_article', 'get_catalog_item'] },
  { slug: 'docusign', exportName: 'docusign', actions: ['getEnvelope', 'listEnvelopes', 'listTemplates', 'findEnvelopeRecipients'] },
  { slug: 'shippo', exportName: 'shippo', actions: ['create_order', 'find_order', 'find_shipping_label'] },
  { slug: 'quickbooks', exportName: 'quickbooks', actions: ['find_invoice', 'find_customer', 'find_payment', 'find_vendor', 'find_account', 'read_aging_report', 'create_invoice', 'create_bill', 'create_vendor', 'record_payment', 'record_bill_payment'] },
  { slug: 'quickbooks-sandbox', exportName: 'quickbooksSandbox', actions: ['find_invoice', 'find_customer', 'find_payment', 'find_vendor', 'find_account', 'read_aging_report', 'create_invoice', 'create_bill', 'create_vendor', 'record_payment', 'record_bill_payment'] },
  { slug: 'xero', exportName: 'xero', actions: ['xero_find_contact', 'xero_find_invoice', 'xero_get_invoice', 'xero_search_invoices', 'xero_search_payments', 'xero_get_aged_receivables', 'xero_get_aged_payables', 'xero_list_accounts', 'xero_list_organisations', 'xero_create_contact', 'xero_create_invoice', 'xero_create_bill', 'xero_create_payment', 'xero_get_contact', 'xero_get_organisation'] },
  { slug: 'microsoft-dynamics-365-business-central', exportName: 'microsoftDynamics365BusinessCentral', actions: ['get-record', 'search-records', 'create-record', 'update-record'] },
  { slug: 'shopify', exportName: 'shopify', authType: 'OAUTH2', actions: ['get_order', 'search_orders', 'list_order_fulfillment_orders', 'get_fulfillment_order', 'create_fulfillment', 'update_fulfillment_tracking', 'list_locations', 'list_inventory_levels', 'get_inventory_item', 'adjust_inventory_quantities', 'get_product', 'search_products', 'get_fulfillment_details', 'search_customers', 'get_customer_profile', 'list_order_fulfillments'] },
  { slug: 'onfleet', exportName: 'onfleet', actions: ['create_task', 'get_task', 'get_tasks', 'update_task', 'complete_task', 'get_worker', 'get_teams', 'get_hubs'] },
  { slug: 'stripe', exportName: 'stripe', actions: ['get_customer', 'search_customers', 'list_customers', 'get_invoice', 'list_invoices', 'list_subscriptions', 'retrieve_balance', 'create_customer_ai', 'create_invoice_ai'] },
  { slug: 'linear', exportName: 'linear', actions: ['linear_issue_get', 'linear_issues_list', 'linear_issues_search', 'linear_teams_list', 'linear_workflow_states_list', 'linear_issue_create', 'linear_issue_update', 'linear_comment_create'] },
  { slug: 'airtable', exportName: 'airtable', actions: ['list_bases', 'get_base_schema_ai', 'list_records', 'search_records', 'get_record', 'create_record_ai', 'update_record_ai'] },
  { slug: 'jira-cloud', exportName: 'jiraCloud', actions: ['list_projects', 'search_issues_by_jql', 'fetch_issue', 'list_comments', 'create_issue_with_fields', 'edit_issue', 'add_comment'] },
  { slug: 'hubspot', exportName: 'hubspot', authType: 'CUSTOM_AUTH', actions: ['search_objects', 'find-contact', 'get-contact', 'get-deal', 'get-company', 'create-contact', 'update-contact', 'create-deal', 'create_note'] },
  { slug: 'zendesk', exportName: 'zendesk', authType: 'CUSTOM_AUTH', actions: ['zendesk_list_tickets', 'zendesk_get_ticket', 'zendesk_search', 'zendesk_list_ticket_comments', 'zendesk_create_ticket', 'zendesk_update_ticket', 'zendesk_add_ticket_comment'] },
  { slug: 'intercom', exportName: 'intercom', authType: 'CUSTOM_AUTH', actions: ['find-user', 'find-company', 'find-conversation', 'get-conversation', 'create-or-update-user', 'replyToConversation', 'addNoteToConversation'] },
  { slug: 'twilio', exportName: 'twilio', actions: ['get_message', 'phone_number_lookup', 'send_sms', 'make_call'] },
  { slug: 'sendgrid', exportName: 'sendgrid', authType: 'SECRET_TEXT', actions: ['find_list_by_name', 'check_global_suppression', 'send_email', 'send_dynamic_template', 'create_or_update_contact', 'add_to_global_suppression'] },
  { slug: 'resend', exportName: 'resend', actions: ['list_emails', 'get_email_status', 'list_audiences', 'get_contact', 'send_email', 'create_contact'] },
  { slug: 'monday', exportName: 'monday', actions: ['monday_list_boards', 'monday_list_board_items', 'monday_get_items', 'monday_create_board_item', 'monday_change_simple_column_value', 'monday_post_item_update'] },
  { slug: 'calendly', exportName: 'calendly', actions: ['list_event_types', 'list_scheduled_events', 'get_scheduled_event', 'find_invitee_bookings', 'create_scheduling_link', 'cancel_scheduled_event'] },
  { slug: 'attio', exportName: 'attio', actions: ['attio_list_objects', 'attio_query_records', 'attio_search_records', 'attio_get_record', 'attio_get_note', 'attio_create_record', 'attio_update_record', 'attio_create_note'] },
  { slug: 'klaviyo', exportName: 'klaviyo', authType: 'SECRET_TEXT', actions: ['findProfileByEmailPhone', 'findListByName', 'createProfile', 'updateProfile', 'createList', 'addProfileToList'] },
  { slug: 'supabase', exportName: 'supabase', actions: ['list_tables', 'get_table_schema', 'search_rows', 'get_user', 'create_row', 'update_row', 'create_user'] },
  { slug: 'trello', exportName: 'trello', actions: ['list_boards', 'list_lists', 'search_cards', 'get_card_ai', 'create_card_ai', 'update_card_ai', 'add_comment_to_card'] },
  { slug: 'pagerduty', exportName: 'pagerduty', actions: ['list_incidents', 'get_incident', 'create_incident', 'acknowledge_incident', 'resolve_incident'] },
  { slug: 'sendinblue', exportName: 'sendinblue', actions: ['list_contacts', 'find_contact', 'get_company', 'create_or_update_contact', 'create_company', 'send_transactional_email'] },
  { slug: 'posthog', exportName: 'posthog', actions: ['list_persons', 'get_feature_flags', 'create_event', 'create_project'] },
  { slug: 'front', exportName: 'front', actions: ['findConversation', 'findAccount', 'createContact', 'addComment', 'sendReply', 'updateConversation'] },
  { slug: 'whatsapp', exportName: 'whatsapp', actions: ['list_phone_numbers', 'list_message_templates', 'sendMessage', 'send_template', 'mark_message_as_read'] },
  { slug: 'woocommerce', exportName: 'woocommerce', actions: ['list_orders', 'get_order', 'create_order', 'update_order', 'list_customers', 'get_customer', 'list_products'] },
  { slug: 'cal-com', exportName: 'calcom', actions: ['calcom_list_event_types', 'calcom_get_available_slots', 'calcom_list_bookings', 'calcom_get_booking', 'calcom_create_booking', 'calcom_cancel_booking'] },
  { slug: 'coda', exportName: 'coda', actions: ['list_docs', 'list_doc_tables', 'list_rows', 'get_row_by_id', 'create_rows', 'update_row_by_id'] },
  { slug: 'apollo', exportName: 'apollo', actions: ['matchPerson', 'enrichCompany', 'newsArticlesSearch', 'organizationJobPostings', 'organizationSearch', 'peopleSearch'] },
  { slug: 'close', exportName: 'close', actions: ['create_lead', 'create_contact', 'find_lead', 'create_opportunity', 'find_contact'] },
  { slug: 'salesloft', exportName: 'salesloft', actions: ['create_person', 'update_person', 'get_person', 'list_people', 'create_cadence_membership', 'list_cadences', 'create_note'] },
  { slug: 'pandadoc', exportName: 'pandadoc', actions: ['createDocumentFromTemplate', 'createAttachment', 'createOrUpdateContact', 'findDocument', 'getDocumentAttachments', 'getDocumentDetails', 'downloadDocument'] },
  { slug: 'aircall', exportName: 'aircall', actions: ['commentACall', 'createAContact', 'findCalls', 'findContact', 'getCall', 'tagACall', 'updateContact'] },
  { slug: 'crisp', exportName: 'crisp', actions: ['add_note', 'create_conversation', 'create_update_contact', 'change_state', 'find_conversation', 'find_user_profile'] },
  { slug: 'postmark', exportName: 'postmark', actions: ['send_email', 'send_email_with_template', 'get_email_bounces', 'get_delivery_stats'] },
  { slug: 'mailgun', exportName: 'mailgun', actions: ['send_email', 'validate_email', 'add_mailing_list_member', 'get_events', 'get_domain_stats', 'list_bounces', 'delete_bounces_bulk', 'get_domain_health'] },
  { slug: 'firecrawl', exportName: 'firecrawl', actions: ['scrape', 'extract', 'crawl', 'crawlResults', 'map', 'scrape_url', 'crawl_website', 'get_crawl_results', 'map_website', 'extract_data', 'batch_scrape', 'get_batch_scrape_results', 'get_batch_scrape_errors', 'cancel_batch_scrape', 'get_crawl_errors', 'cancel_crawl', 'list_active_crawls', 'search_web', 'start_agent', 'get_agent_status'] },
  { slug: 'tally', exportName: 'tally', actions: ['list_forms', 'create_form', 'get_form', 'update_form', 'delete_form', 'list_form_questions', 'list_submissions', 'get_submission', 'delete_submission', 'get_form_metrics', 'get_form_visit_analytics', 'get_form_submission_analytics', 'get_form_analytics_dimensions', 'get_form_drop_off_analytics', 'list_workspaces', 'create_workspace', 'get_workspace', 'rename_workspace', 'delete_workspace', 'list_workspace_folders', 'create_folder', 'rename_folder', 'delete_folder', 'get_current_user'] },
  // END GENERATED PIECES (sync-pieces.mjs)
].flatMap(({ slug, exportName, authType, actions }) => {
  const piece = `@activepieces/piece-${slug}`;
  const version = dependencyVersion({ manifest: runnerManifest, name: piece });
  return actions.map((action) => Object.freeze({ piece, action, exportName, forkDirectory: slug, ...(authType ? { authType } : {}), version }));
}));

export const pieceCatalog = { entries, validateTuple, loadAction, prepare, validateTriggerTuple, loadTrigger, prepareTrigger, validateLoader, prepareLoader, exportProps, exportAuth, exportActions, exportTriggers, verifyVersions, camelToSnake };
