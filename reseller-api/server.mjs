import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import dns from 'node:dns';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import pg from 'pg';

try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
  const origLookup = dns.lookup.bind(dns);
  dns.lookup = function (hostname, options, callback) {
    let cb = callback;
    let opts = options;
    if (typeof options === 'function') {
      cb = options;
      opts = {};
    } else if (typeof options === 'number') {
      opts = { family: options };
    } else {
      opts = options || {};
    }
    if (typeof hostname === 'string' && hostname.endsWith('iecloudbase.com')) {
      dns.resolve4(hostname, (err, addresses) => {
        if (!err && Array.isArray(addresses) && addresses.length > 0) {
          if (opts.all) {
            return cb(null, addresses.map((a) => ({ address: a, family: 4 })));
          }
          return cb(null, addresses[0], 4);
        }
        return origLookup(hostname, options, callback);
      });
      return;
    }
    return origLookup(hostname, options, callback);
  };
} catch {}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const idx = trimmed.indexOf('=');
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (!process.env[k]) process.env[k] = v;
  }
}

const API_BASE = (process.env.NAMECOM_API_BASE || 'https://api.dev.name.com').replace(/\/+$/, '');
const USERNAME = process.env.NAMECOM_USERNAME || '';
const TOKEN = process.env.NAMECOM_TOKEN || '';
const MARKUP_USD = parseFloat(process.env.MARKUP_USD || '3.00');
const PORT = parseInt(process.env.PORT || '4000', 10);

const AUTH_HEADER = 'Basic ' + Buffer.from(`${USERNAME}:${TOKEN}`).toString('base64');

const STALWART_BASE = (process.env.STALWART_API_BASE || 'https://mail-admin.iecloudbase.com').replace(/\/+$/, '');
const STALWART_AUTH =
  'Basic ' + Buffer.from(`${process.env.STALWART_ADMIN_USER || 'admin'}:${process.env.STALWART_ADMIN_PASS || ''}`).toString('base64');

const DOKPLOY_BASE = (process.env.DOKPLOY_API_BASE || 'https://paas.iecloudbase.com').replace(/\/+$/, '');
const DOKPLOY_KEY = process.env.DOKPLOY_API_KEY || '';
const DOKPLOY_APPS_DOMAIN = process.env.DOKPLOY_APPS_DOMAIN || 'apps.iecloudbase.com';
const COMPOSIO_KEY = process.env.COMPOSIO_API_KEY || '';
const COMPOSIO_BASE = 'https://backend.composio.dev/api/v3';
const COMPOSIO_USER_ID = 'iecloudbase-default';
const GIT_CONFIG_PATH = path.join(__dirname, '.git-config.json');

async function composioFetch(endpoint, options = {}) {
  if (!COMPOSIO_KEY) throw new Error('COMPOSIO_API_KEY is not configured');
  const res = await fetch(`${COMPOSIO_BASE}${endpoint}`, {
    ...options,
    headers: {
      'x-api-key': COMPOSIO_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.error?.message || data?.message || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function getOrCreateComposioAuthConfig(toolkitSlug) {
  const existing = await composioFetch(`/auth_configs?toolkit_slug=${encodeURIComponent(toolkitSlug)}`);
  const active = (existing?.items || []).find((a) => !a.is_disabled);
  if (active?.id) return active.id;
  const created = await composioFetch('/auth_configs', {
    method: 'POST',
    body: JSON.stringify({
      toolkit: { slug: toolkitSlug },
      auth_config: {
        name: `ieCloudbase ${toolkitSlug}`,
        type: 'use_composio_managed_auth',
      },
    }),
  });
  return created?.auth_config?.id;
}

async function getActiveComposioAccount(toolkitSlug, userId = COMPOSIO_USER_ID) {
  if (!COMPOSIO_KEY) return null;
  try {
    const list = await composioFetch(`/connected_accounts?toolkit_slugs=${encodeURIComponent(toolkitSlug)}&statuses=ACTIVE&limit=20`);
    const items = list?.items || [];
    return items.find((c) => c.user_id === userId && c.status === 'ACTIVE') || null;
  } catch {
    return null;
  }
}

async function composioGitHubProxy(apiPath, connectedAccountId, userId = COMPOSIO_USER_ID) {
  const endpoint = apiPath.startsWith('http') ? apiPath : `https://api.github.com${apiPath}`;
  const resp = await composioFetch('/tools/execute/proxy', {
    method: 'POST',
    body: JSON.stringify({
      endpoint,
      method: 'GET',
      connected_account_id: connectedAccountId,
      user_id: userId,
      parameters: [
        { name: 'Accept', value: 'application/vnd.github+json', type: 'header' },
        { name: 'User-Agent', value: 'ieCloudbase-PaaS', type: 'header' },
      ],
    }),
  });
  if (resp?.status && resp.status >= 400) {
    const err = new Error(resp?.data?.message || `GitHub HTTP ${resp.status}`);
    err.status = resp.status;
    throw err;
  }
  return resp?.data ?? resp;
}

const PRIVATE_LOCKS_PATH = path.join(__dirname, '.private-locks.json');
function readPrivateLocks() {
  try { return fs.existsSync(PRIVATE_LOCKS_PATH) ? JSON.parse(fs.readFileSync(PRIVATE_LOCKS_PATH, 'utf-8')) : {}; } catch { return {}; }
}
function writePrivateLocks(obj) {
  fs.writeFileSync(PRIVATE_LOCKS_PATH, JSON.stringify(obj, null, 2), 'utf-8');
}
function hashLockPassword(password, saltHex = null) {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}
function verifyLockPassword(password, salt, expectedHash) {
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function readGitConfig() {
  try {
    if (fs.existsSync(GIT_CONFIG_PATH)) return JSON.parse(fs.readFileSync(GIT_CONFIG_PATH, 'utf-8'));
  } catch {}
  return { provider: 'github', username: '', token: '', avatarUrl: '', publicRepos: 0, connected: false };
}

function writeGitConfig(cfg) {
  fs.writeFileSync(GIT_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
}

async function githubFetch(apiPath, token = '') {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'ieCloudbase-PaaS',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`https://api.github.com${apiPath}`, { headers });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.message || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function parseRepoSlug(input) {
  const s = (input || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const m = s.match(/github\.com[/:]([^/]+\/[^/]+)$/i);
  if (m) return m[1];
  if (/^[^/\s]+\/[^/\s]+$/.test(s)) return s;
  return '';
}

function parseBlueprintSummary(yamlText, filePath) {
  let doc;
  try {
    doc = yaml.load(yamlText || '');
  } catch (err) {
    const e = new Error(`Invalid YAML syntax in ${filePath}: ${err.message}`);
    e.status = 422;
    throw e;
  }
  if (!doc || typeof doc !== 'object') {
    const e = new Error(`Empty or invalid Blueprint YAML in ${filePath}`);
    e.status = 422;
    throw e;
  }

  const isCompose = /compose/i.test(filePath) || (doc.services && !Array.isArray(doc.services) && typeof doc.services === 'object');
  const items = [];
  const requiredEnvVars = [];

  if (isCompose) {
    for (const [name, def] of Object.entries(doc.services || {})) {
      const cfg = def && typeof def === 'object' ? def : {};
      let port = '';
      if (Array.isArray(cfg.ports) && cfg.ports.length > 0) {
        const first = String(cfg.ports[0]);
        const m = first.match(/:(\d+)/);
        port = m ? m[1] : first;
      }
      items.push({
        name,
        type: 'service',
        runtime: 'Docker Compose',
        image: cfg.image || (cfg.build ? `build: ${typeof cfg.build === 'string' ? cfg.build : cfg.build.context || '.'}` : ''),
        port,
      });
    }
    return { format: 'docker-compose', items, requiredEnvVars };
  }

  const parsed = parseRenderYaml(yamlText);
  for (const db of parsed.databases) {
    items.push({
      name: db.name,
      type: 'postgres',
      runtime: `PostgreSQL ${db.postgresMajorVersion || 16}`,
      image: `postgres:${db.postgresMajorVersion || 16}`,
      port: '5432',
    });
  }
  for (const svc of parsed.services) {
    items.push({
      name: svc.name || 'web-service',
      type: svc.type || 'web',
      runtime: svc.runtime || (svc.image ? 'image' : svc.dockerfilePath ? 'docker' : 'node'),
      image: svc.image || svc.dockerfilePath || svc.buildCommand || '',
      port: svc.port || '10000',
      disk: svc.disk || null,
      fromServiceRefs: (svc.envVars || [])
        .filter((e) => e.fromService && e.fromService.name)
        .map((e) => ({ key: e.key, name: e.fromService.name, property: e.fromService.property || 'host' })),
      fromDatabaseRefs: (svc.envVars || [])
        .filter((e) => e.fromDatabase && e.fromDatabase.name)
        .map((e) => ({ key: e.key, name: e.fromDatabase.name, property: e.fromDatabase.property || 'connectionString' })),
    });
    for (const ev of svc.envVars || []) {
      if (ev.sync === false) {
        requiredEnvVars.push({ service: svc.name || 'web-service', key: ev.key });
      }
    }
  }
  return { format: 'render-blueprint', items, requiredEnvVars };
}

function parseRenderYaml(yamlText) {
  const doc = yaml.load(yamlText || '') || {};
  const databases = (Array.isArray(doc.databases) ? doc.databases : []).map((db) => ({
    name: String(db?.name || '').trim(),
    databaseName: String(db?.databaseName || '').trim(),
    user: String(db?.user || '').trim(),
    postgresMajorVersion: db?.postgresMajorVersion ? String(db.postgresMajorVersion) : '16',
  })).filter((d) => d.name);

  const services = (Array.isArray(doc.services) ? doc.services : []).map((s) => {
    const rawEnvVars = Array.isArray(s?.envVars) ? s.envVars : [];
    const envVars = rawEnvVars.map((ev) => ({
      key: String(ev?.key || '').trim(),
      value: ev?.value !== undefined ? String(ev.value) : undefined,
      generateValue: Boolean(ev?.generateValue),
      sync: ev?.sync === false ? false : true,
      fromDatabase: ev?.fromDatabase ? {
        name: String(ev.fromDatabase.name || '').trim(),
        property: String(ev.fromDatabase.property || 'connectionString').trim(),
      } : null,
      fromService: ev?.fromService ? {
        name: String(ev.fromService.name || '').trim(),
        type: String(ev.fromService.type || 'web').trim(),
        property: String(ev.fromService.property || 'host').trim(),
      } : null,
    })).filter((e) => e.key);

    let port = '10000';
    const portEv = envVars.find((e) => e.key.toUpperCase() === 'PORT' && e.value);
    if (portEv) port = portEv.value;

    const rawDockerCmd = s?.dockerCommand;
    const dockerCommand = Array.isArray(rawDockerCmd)
      ? rawDockerCmd.map((x) => String(x)).join(' ')
      : String(rawDockerCmd || '').trim();
    const rawDisk = s?.disk && typeof s.disk === 'object' ? s.disk : null;
    const disk = rawDisk && rawDisk.mountPath ? {
      name: String(rawDisk.name || `${s?.name || 'svc'}-disk`).trim(),
      mountPath: String(rawDisk.mountPath).trim(),
      sizeGB: Math.min(1000, Math.max(1, Math.round(Number(rawDisk.sizeGB || 10)))),
    } : null;

    return {
      type: String(s?.type || 'web').trim(),
      name: String(s?.name || '').trim(),
      runtime: String(s?.runtime || s?.env || '').trim(),
      image: typeof s?.image === 'string' ? s.image.trim() : String(s?.image?.url || '').trim(),
      dockerfilePath: String(s?.dockerfilePath || '').trim(),
      dockerContext: String(s?.dockerContext || '.').trim(),
      dockerCommand,
      buildCommand: String(s?.buildCommand || '').trim(),
      startCommand: String(s?.startCommand || '').trim(),
      healthCheckPath: String(s?.healthCheckPath || '').trim(),
      disk,
      port,
      envVars,
    };
  });

  return { databases, services };
}

async function dokploy(endpoint, options = {}) {
  const res = await fetch(`${DOKPLOY_BASE}${endpoint}`, {
    ...options,
    headers: {
      'x-api-key': DOKPLOY_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const STALWART_IP = process.env.STALWART_ELASTIC_IP || '46.38.243.208';

function stalwartHttpsFetch(urlPath, { method = 'GET', headers = {}, body = null } = {}) {
  const parsed = new URL(`${STALWART_BASE}${urlPath}`);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method,
        servername: parsed.hostname,
        headers: {
          Host: parsed.hostname,
          ...headers,
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        },
        lookup: (_host, opts, cb) => {
          if (typeof opts === 'function') return opts(null, STALWART_IP, 4);
          if (opts && opts.all) return cb(null, [{ address: STALWART_IP, family: 4 }]);
          return cb(null, STALWART_IP, 4);
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let jsonData = null;
          try { jsonData = text ? JSON.parse(text) : null; } catch { jsonData = { raw: text }; }
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage || '',
            text: async () => text,
            json: async () => jsonData,
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const RECALL_VAULT_PUBLIC_URL = (process.env.RECALL_VAULT_PUBLIC_URL || 'https://mail.iecloudbase.com').replace(/\/+$/, '');
const RECALL_VAULT_SECRET = process.env.RECALL_VAULT_SECRET || 'iecb_rcl_vlt_9f8a7c6d5e4b3a21';

function publicVaultRequest(urlPath, method = 'POST', payload = null) {
  const parsed = new URL(`${RECALL_VAULT_PUBLIC_URL}${urlPath}`);
  const body = payload ? JSON.stringify(payload) : null;
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method,
        servername: parsed.hostname,
        headers: {
          Host: parsed.hostname,
          'X-Vault-Secret': RECALL_VAULT_SECRET,
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
        },
        lookup: (_host, opts, cb) => {
          if (typeof opts === 'function') return opts(null, STALWART_IP, 4);
          if (opts && opts.all) return cb(null, [{ address: STALWART_IP, family: 4 }]);
          return cb(null, STALWART_IP, 4);
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
          if (res.statusCode >= 400) return reject(new Error(data?.error || `Vault HTTP ${res.statusCode}`));
          resolve(data);
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

const RECALL_VAULT_PATH = path.join(__dirname, '.recall-vault.json');
function readRecallVault() {
  try {
    if (fs.existsSync(RECALL_VAULT_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(RECALL_VAULT_PATH, 'utf-8'));
      return Array.isArray(parsed?.items) ? parsed : { items: [] };
    }
  } catch {}
  return { items: [] };
}
function writeRecallVault(vault) {
  fs.writeFileSync(RECALL_VAULT_PATH, JSON.stringify(vault, null, 2), 'utf-8');
}

const GROUP_MAIL_PATH = path.join(__dirname, '.group-mail.json');
function readGroupMailStore() {
  try {
    if (fs.existsSync(GROUP_MAIL_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(GROUP_MAIL_PATH, 'utf-8'));
      return {
        groups: Array.isArray(parsed?.groups) ? parsed.groups : [],
        contactGroups: Array.isArray(parsed?.contactGroups) ? parsed.contactGroups : [],
      };
    }
  } catch {}
  return { groups: [], contactGroups: [] };
}
function writeGroupMailStore(store) {
  fs.writeFileSync(GROUP_MAIL_PATH, JSON.stringify(store, null, 2), 'utf-8');
  if (dbPool) {
    dbPool.query(
      "INSERT INTO iecloudbase_kv (key, value, updated_at) VALUES ('group_mail_store', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
      [JSON.stringify(store)]
    ).catch(() => {});
  }
}
function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function stalwartJmap(methodCalls, extraUsing = []) {
  const res = await stalwartHttpsFetch('/jmap/', {
    method: 'POST',
    headers: {
      Authorization: STALWART_AUTH,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap', ...extraUsing],
      methodCalls,
    }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.detail || data?.error || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data?.methodResponses || [];
}

async function stalwartUpload(accountId, buffer, contentType = 'application/octet-stream') {
  const res = await stalwartHttpsFetch(`/jmap/upload/${encodeURIComponent(accountId)}/`, {
    method: 'POST',
    headers: {
      Authorization: STALWART_AUTH,
      'Content-Type': contentType,
      'Content-Length': String(buffer.length),
    },
    body: buffer,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(data?.detail || `Upload HTTP ${res.status}`);
  return data;
}

async function resolveStalwartAccountId(group) {
  if (group?.stalwartId) return group.stalwartId;
  const addr = String(group?.address || '').toLowerCase();
  const local = String(group?.username || '').toLowerCase();
  if (!addr && !local) return null;
  try {
    const accResp = await stalwartJmap([['x:Account/get', { limit: 200 }, 'a0']]);
    const list = accResp[0]?.[1]?.list || [];
    const match = list.find(
      (a) =>
        String(a.emailAddress || '').toLowerCase() === addr ||
        (Array.isArray(a.aliases) && a.aliases.some((al) => String(al).toLowerCase() === addr)) ||
        (String(a.name || '').toLowerCase() === local && addr.endsWith('@iecloudbase.com')),
    );
    return match?.id || null;
  } catch {
    return null;
  }
}

async function syncGroupSieveInStalwart(group, remove = false) {
  try {
    const accountId = await resolveStalwartAccountId(group);
    if (!accountId) return;
    const getResp = await stalwartJmap([['SieveScript/get', { accountId }, 's0']], ['urn:ietf:params:jmap:sieve']);
    const existing = (getResp[0]?.[1]?.list || []).filter((s) => s.name === 'iecloudbase_group_mail');
    const destroyIds = existing.map((s) => s.id).filter(Boolean);

    if (remove || !Array.isArray(group.members) || group.members.length === 0) {
      if (destroyIds.length > 0) {
        await stalwartJmap(
          [['SieveScript/set', { accountId, destroy: destroyIds, onSuccessActivateScript: null }, 's1']],
          ['urn:ietf:params:jmap:sieve'],
        );
      }
      return;
    }

    const lines = [];
    if (group.postPermission === 'members' || group.postPermission === 'admins') {
      const allowed = group.postPermission === 'admins'
        ? (group.admins || [])
        : [...new Set([...(group.members || []), ...(group.admins || [])])];
      if (allowed.length > 0) {
        const listStr = allowed.map((a) => JSON.stringify(String(a).toLowerCase())).join(', ');
        lines.push(`if not address :is "from" [${listStr}] { discard; stop; }`);
      }
    }
    const selfAddr = String(group.address || '').toLowerCase();
    for (const m of group.members) {
      const target = String(m || '').trim().toLowerCase();
      if (target && target !== selfAddr) {
        lines.push(`redirect ${JSON.stringify(target)};`);
      }
    }
    if (group.deliveryMode === 'all_and_inbox') {
      lines.push('keep;');
    }
    if (lines.length === 0) return;

    const up = await stalwartUpload(accountId, Buffer.from(lines.join('\n') + '\n', 'utf-8'), 'application/sieve');
    const setPayload = {
      accountId,
      create: { gs: { name: 'iecloudbase_group_mail', blobId: up.blobId } },
      onSuccessActivateScript: '#gs',
    };
    if (destroyIds.length > 0) setPayload.destroy = destroyIds;
    await stalwartJmap([['SieveScript/set', setPayload, 's1']], ['urn:ietf:params:jmap:sieve']);
  } catch (e) {
    console.warn(`[group-sieve] sync failed for ${group?.address}:`, e.message);
  }
}

async function namecom(endpoint, options = {}) {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    ...options,
    headers: {
      Authorization: AUTH_HEADER,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.message || data?.details || `${res.status} ${res.statusText}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, X-User-Id, X-Auth-Token, X-Payment-Reference',
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const SANDBOX_API_BASE = (process.env.SANDBOX_API_BASE || 'https://sandbox.iecloudbase.com').replace(/\/+$/, '');
const SANDBOX_API_KEY = process.env.SANDBOX_API_KEY || '';
const SANDBOX_HOST = new URL(SANDBOX_API_BASE).hostname;

const TLDS = ['com', 'io', 'net', 'org', 'xyz', 'app'];

const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || '';
const PAYSTACK_PUBLIC_KEY = process.env.PAYSTACK_PUBLIC_KEY || '';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'ieenterprises.ai@gmail.com').trim().toLowerCase();
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const PLATFORM_FILE = path.join(__dirname, '.iecloudbase-platform.json');

const DEFAULT_PLATFORM_STATE = {
  users: [],
  sessions: {},
  resources: { projects: {}, services: {}, sandboxes: {}, emailDomains: {}, mailboxes: {}, unifiedKeys: {} },
  pricing: {
    settlementCurrency: 'NGN',
    autoLiveFx: true,
    usdToNgn: 1600,
    fxBufferPct: 4,
    markupUsd: Number.isFinite(MARKUP_USD) ? MARKUP_USD : 5,
    freeTrialLimit: 1,
    ratesFromUsd: { USD: 1, NGN: 1600, GBP: 0.79, EUR: 0.92, GHS: 15.5, KES: 129, ZAR: 18.2 },
    prices: {
      webStarter: 7,
      webStandard: 25,
      webPro: 85,
      postgres: 10.5,
      redis: 10,
      blueprint: 15,
      diskPerGb: 0.25,
      sandbox: 5,
      emailDomain: 4,
      mailbox: 2.5,
      storagePack10Gb: 3,
      aiModels: 9,
    },
  },
  subscriptions: [],
  payments: [],
  snapshots: [],
};

function readPlatformStateSync() {
  let state = null;
  try {
    if (fs.existsSync(PLATFORM_FILE)) {
      state = JSON.parse(fs.readFileSync(PLATFORM_FILE, 'utf-8'));
    }
  } catch {}
  const merged = {
    ...DEFAULT_PLATFORM_STATE,
    ...(state || {}),
    resources: { ...DEFAULT_PLATFORM_STATE.resources, ...(state?.resources || {}) },
    pricing: {
      ...DEFAULT_PLATFORM_STATE.pricing,
      ...(state?.pricing || {}),
      prices: { ...DEFAULT_PLATFORM_STATE.pricing.prices, ...(state?.pricing?.prices || {}) },
      ratesFromUsd: { ...DEFAULT_PLATFORM_STATE.pricing.ratesFromUsd, ...(state?.pricing?.ratesFromUsd || {}) },
    },
  };
  if (ADMIN_EMAIL && ADMIN_PASSWORD_HASH) {
    const idx = merged.users.findIndex((u) => u.email === ADMIN_EMAIL);
    if (idx === -1) {
      merged.users.unshift({
        id: 'usr_admin',
        email: ADMIN_EMAIL,
        name: 'Admin',
        role: 'admin',
        passwordHash: ADMIN_PASSWORD_HASH,
        createdAt: new Date().toISOString(),
      });
    } else {
      merged.users[idx].role = 'admin';
      merged.users[idx].passwordHash = ADMIN_PASSWORD_HASH;
    }
  }
  return merged;
}

let platformStateCache = null;
async function loadPlatformState() {
  if (platformStateCache) return platformStateCache;
  if (dbPool) {
    try {
      const r = await dbPool.query("SELECT value FROM iecloudbase_kv WHERE key = 'platform_state'");
      if (r.rows?.[0]?.value) {
        const dbVal = r.rows[0].value;
        fs.writeFileSync(PLATFORM_FILE, JSON.stringify(dbVal, null, 2), 'utf-8');
      }
    } catch {}
  }
  platformStateCache = readPlatformStateSync();
  return platformStateCache;
}

async function savePlatformState(state) {
  platformStateCache = state;
  try { fs.writeFileSync(PLATFORM_FILE, JSON.stringify(state, null, 2), 'utf-8'); } catch {}
  if (dbPool) {
    try {
      await dbPool.query(
        "INSERT INTO iecloudbase_kv (key, value, updated_at) VALUES ('platform_state', $1::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
        [JSON.stringify(state)],
      );
    } catch {}
  }
}

function hashPlatformPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(String(password), salt, 64).toString('hex')}`;
}

function verifyPlatformPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hex] = stored.split(':');
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

async function verifyKeyAgainstSandboxApi(rawKey) {
  if (!rawKey || !rawKey.startsWith('sbk_')) return false;
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: SANDBOX_HOST,
        port: 443,
        path: '/sandboxes?limit=1',
        method: 'GET',
        servername: SANDBOX_HOST,
        headers: { 'X-Api-Key': rawKey },
        lookup: (_h, opts, cb) => (opts?.all ? cb(null, [{ address: STALWART_IP, family: 4 }]) : cb(null, STALWART_IP, 4)),
      },
      (resp) => {
        resp.resume();
        resolve(resp.statusCode >= 200 && resp.statusCode < 300);
      },
    );
    req.setTimeout(4000, () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function getAuthUser(req) {
  const state = await loadPlatformState();
  const sessToken = String(req.headers['x-auth-token'] || '').trim();
  if (sessToken) {
    const sess = state.sessions?.[sessToken];
    if (sess && (!sess.expiresAt || Date.now() <= sess.expiresAt)) {
      const user = state.users.find((u) => u.id === sess.userId);
      if (user && !user.suspended) return user;
    }
  }
  const authHdr = String(req.headers['authorization'] || '').trim();
  const bearer = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
  const apiKey = bearer || String(req.headers['x-api-key'] || '').trim();
  if (apiKey && apiKey.startsWith('sbk_')) {
    const kh = crypto.createHash('sha256').update(apiKey).digest('hex');
    const entry = (state.resources?.unifiedKeys || {})[kh];
      if (entry && !entry.revoked) {
        const user = state.users.find((u) => u.id === entry.userId);
        if (user && !user.suspended) return user;
        if (entry.role === 'admin' || entry.userId === '__admin__') {
          return { id: entry.userId || '__admin__', email: entry.email || ADMIN_EMAIL, role: 'admin' };
        }
      }
      if (!entry && (await verifyKeyAgainstSandboxApi(apiKey))) {
        return { id: '__admin__', email: ADMIN_EMAIL, role: 'admin' };
      }
  }
  return null;
}

async function requirePaidOrAdmin(req, res, { action, amountUsd, deferConsume = false }) {
  const user = await getAuthUser(req);
  if (!user) return { user: null, allowed: true, isAdmin: true }; // backward-compatible if called without auth token
  if (user.role === 'admin') return { user, allowed: true, isAdmin: true };
  if (!(amountUsd > 0)) return { user, allowed: true, isAdmin: false };
  const state = await loadPlatformState();
  // Check if user already pre-subscribed to a matching Plan Credit in Billing & Revenue
  const planMatchMap = {
    web_starter: ['starter', 'standard', 'pro', 'dedicated'],
    web_standard: ['standard', 'pro', 'dedicated'],
    web_pro: ['pro', 'dedicated'],
    postgres: ['postgres'],
    redis: ['redis'],
    blueprint: ['blueprint', 'pro', 'dedicated'],
    email_domain: ['email_domain'],
    sandbox: ['sandbox'],
  };
  const allowedPlans = planMatchMap[action] || [action];
  const prePaidSub = state.subscriptions.find(
    (s) =>
      s.userId === user.id &&
      s.status === 'active' &&
      s.resourceKind === 'plans' &&
      !s.boundResourceId &&
      s.paidUntil > Date.now() &&
      allowedPlans.includes(String(s.plan || '').toLowerCase()) &&
      Number(s.amountUsd || 0) >= Number(amountUsd || 0),
  );
  if (prePaidSub) {
    const consume = async (resourceId = '', resourceName = '') => {
      const fresh = await loadPlatformState();
      const target = fresh.subscriptions.find((s) => s.id === prePaidSub.id);
      if (target) {
        target.boundResourceId = resourceId || `used_${Date.now()}`;
        target.boundAction = action;
        if (resourceName) target.boundResourceName = resourceName;
        await savePlatformState(fresh);
      }
    };
    if (!deferConsume) await consume();
    return { user, allowed: true, isAdmin: false, prePaidSub, consume };
  }
  const ref = String(req.headers['x-payment-reference'] || '').trim();
  if (!ref) {
    const uRec = state.users.find((u) => u.id === user.id);
    if (uRec && Number(uRec.creditsUsd || 0) >= Number(amountUsd)) {
      uRec.creditsUsd = Number((Number(uRec.creditsUsd || 0) - Number(amountUsd)).toFixed(2));
      const payEntry = {
        id: 'pay_' + crypto.randomBytes(6).toString('hex'),
        reference: 'CRD_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'),
        userId: user.id,
        email: user.email,
        action,
        description: `Paid from Prepaid Credits (${action})`,
        amountUsd: Number(amountUsd),
        currencyCharged: 'USD',
        amountCharged: Number(amountUsd),
        status: 'success',
        consumed: true,
        paidWith: 'credits',
        createdAt: new Date().toISOString(),
      };
      state.payments.unshift(payEntry);
      if (uRec.autoTopUp?.enabled && uRec.savedCard?.authorization_code && uRec.creditsUsd < Number(uRec.autoTopUp.thresholdUsd || 5)) {
        const topAmt = Math.max(5, Number(uRec.autoTopUp.amountUsd || 10));
        const topRes = await chargeSavedCard(state, uRec, topAmt, 'topup', `Auto Top-Up ($${topAmt.toFixed(2)})`);
        if (topRes.ok) uRec.creditsUsd = Number((uRec.creditsUsd + topAmt).toFixed(2));
      }
      await savePlatformState(state);
      return { user, allowed: true, isAdmin: false, paidWith: 'credits', payment: payEntry };
    }
    if (uRec?.savedCard?.authorization_code) {
      const cardRes = await chargeSavedCard(state, uRec, Number(amountUsd), action, `ieCloudbase — ${action}`);
      if (cardRes.ok) {
        return { user, allowed: true, isAdmin: false, paidWith: 'saved_card', payment: cardRes.payment };
      }
    }
    sendJson(res, 402, { error: 'Payment required before provisioning', paymentRequired: true, action, amountUsd });
    return { user, allowed: false, isAdmin: false };
  }
  const pay = state.payments.find((p) => p.reference === ref && p.userId === user.id && p.status === 'success' && !p.consumed);
  if (!pay) {
    sendJson(res, 402, { error: 'Valid unconsumed Paystack payment reference is required', paymentRequired: true, action, amountUsd });
    return { user, allowed: false, isAdmin: false };
  }
  const consume = async () => {
    const fresh = await loadPlatformState();
    const targetPay = fresh.payments.find((p) => p.reference === ref && p.userId === user.id);
    if (targetPay && !targetPay.consumed) {
      targetPay.consumed = true;
      targetPay.consumedAction = action;
      await savePlatformState(fresh);
    }
  };
  if (!deferConsume) await consume();
  return { user, allowed: true, isAdmin: false, payment: pay, consume };
}

async function recordResourceOwnership(kind, resourceId, user, { name = '', plan = 'starter', amountUsd = 0, paymentRef = '' } = {}) {
  if (!user || !resourceId) return;
  const state = await loadPlatformState();
  if (!state.resources[kind]) state.resources[kind] = {};
  state.resources[kind][resourceId] = user.id;
  if (user.role !== 'admin' && amountUsd > 0) {
    state.subscriptions.unshift({
      id: 'sub_' + crypto.randomBytes(6).toString('hex'),
      userId: user.id,
      email: user.email,
      resourceKind: kind,
      resourceId,
      resourceName: name || resourceId,
      plan,
      amountUsd,
      paidUntil: Date.now() + 30 * 86400 * 1000,
      status: 'active',
      lastPaymentRef: paymentRef || null,
      createdAt: new Date().toISOString(),
    });
  }
  await savePlatformState(state);
}

async function chargeSavedCard(state, userObj, amountUsd, action, description) {
  const authCode = userObj?.savedCard?.authorization_code;
  if (!authCode || userObj.savedCard.autoRenew === false || !PAYSTACK_SECRET_KEY || !(amountUsd > 0)) {
    return { ok: false, reason: 'No reusable card with auto-renew enabled' };
  }
  const usdToNgn = Number(state.pricing?.usdToNgn || 1600);
  const bufPct = Number(state.pricing?.fxBufferPct ?? 4);
  const amountNgn = Number((amountUsd * usdToNgn * (1 + bufPct / 100)).toFixed(2));
  const kobo = Math.max(100, Math.round(amountNgn * 100));
  const ref = `auto_${action}_${crypto.randomBytes(6).toString('hex')}`;
  try {
    const r = await fetch('https://api.paystack.co/transaction/charge_authorization', {
      method: 'POST',
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authorization_code: authCode,
        email: userObj.savedCard.email || userObj.email,
        amount: kobo,
        currency: 'NGN',
        reference: ref,
        metadata: { action, description, amountUsd, autoCharged: true },
      }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d?.data?.status !== 'success') {
      return { ok: false, reason: d?.data?.gateway_response || d?.message || 'Auto-charge declined' };
    }
    const pay = {
      id: 'pay_' + crypto.randomBytes(6).toString('hex'),
      reference: d.data.reference || ref,
      userId: userObj.id,
      email: userObj.email,
      action,
      description,
      amountUsd: Number(amountUsd),
      currencyCharged: 'NGN',
      amountCharged: Number(d.data.amount || kobo) / 100,
      status: 'success',
      autoCharged: true,
      consumed: true,
      createdAt: new Date().toISOString(),
    };
    state.payments.unshift(pay);
    if (state.payments.length > 500) state.payments = state.payments.slice(0, 500);
    return { ok: true, payment: pay };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function runAutoSuspendSweep() {
  const state = await loadPlatformState();
  const graceMs = 3 * 86400 * 1000;
  const now = Date.now();
  let changed = false;
  let suspendedCount = 0;
  for (const sub of state.subscriptions) {
    if (sub.status !== 'active' || !sub.paidUntil || now <= sub.paidUntil) continue;
    const owner = (state.users || []).find((u) => u.id === sub.userId);
    if (owner && owner.role !== 'admin' && owner.savedCard?.authorization_code && owner.savedCard.autoRenew !== false && Number(sub.amountUsd || 0) > 0) {
      const charged = await chargeSavedCard(state, owner, Number(sub.amountUsd), `renew_${sub.plan || 'service'}`, `Auto-renewal: ${sub.name || sub.plan}`);
      if (charged.ok) {
        sub.paidUntil = now + 30 * 86400 * 1000;
        sub.lastRenewedAt = new Date().toISOString();
        changed = true;
        continue;
      }
    }
    if (now <= sub.paidUntil + graceMs) continue;
    try {
      if (sub.resourceKind === 'services') {
        await dokploy('/api/application.stop', { method: 'POST', body: JSON.stringify({ applicationId: sub.resourceId }) }).catch(() => {});
      } else if (sub.resourceKind === 'postgres') {
        await dokploy('/api/postgres.stop', { method: 'POST', body: JSON.stringify({ postgresId: sub.resourceId }) }).catch(() => {});
      }
    } catch {}
    sub.status = 'suspended';
    suspendedCount++;
    changed = true;
  }
  if (changed) await savePlatformState(state);
  return suspendedCount;
}
setInterval(() => { runAutoSuspendSweep().catch(() => {}); }, 6 * 3600 * 1000).unref();

let lastLiveFxSyncMs = 0;
let liveFxSyncPromise = null;
async function refreshLiveFxRatesIfStale(force = false) {
  const state = await loadPlatformState();
  if (state.pricing?.autoLiveFx === false && !force) return state;
  if (!force && Date.now() - lastLiveFxSyncMs < 30 * 60 * 1000 && state.pricing?.fxUpdatedAt) {
    return state;
  }
  if (liveFxSyncPromise) return liveFxSyncPromise;
  liveFxSyncPromise = (async () => {
    try {
      let rates = null;
      let source = 'open.er-api.com';
      try {
        const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(5000) });
        if (res.ok) {
          const data = await res.json();
          if (data?.rates?.NGN > 100) rates = data.rates;
        }
      } catch {}
      if (!rates) {
        const res2 = await fetch('https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json', { signal: AbortSignal.timeout(5000) });
        if (res2.ok) {
          const d2 = await res2.json();
          if (d2?.usd?.ngn > 100) {
            source = 'currency-api';
            rates = {
              NGN: d2.usd.ngn,
              GHS: d2.usd.ghs,
              KES: d2.usd.kes,
              ZAR: d2.usd.zar,
              GBP: d2.usd.gbp,
              EUR: d2.usd.eur,
              CAD: d2.usd.cad,
            };
          }
        }
      }
      if (rates && Number(rates.NGN) > 100) {
        const fresh = await loadPlatformState();
        fresh.pricing.usdToNgn = Number(Number(rates.NGN).toFixed(2));
        fresh.pricing.ratesFromUsd = {
          USD: 1,
          NGN: fresh.pricing.usdToNgn,
          GBP: Number(Number(rates.GBP || fresh.pricing.ratesFromUsd?.GBP || 0.79).toFixed(4)),
          EUR: Number(Number(rates.EUR || fresh.pricing.ratesFromUsd?.EUR || 0.92).toFixed(4)),
          GHS: Number(Number(rates.GHS || fresh.pricing.ratesFromUsd?.GHS || 12).toFixed(2)),
          KES: Number(Number(rates.KES || fresh.pricing.ratesFromUsd?.KES || 130).toFixed(2)),
          ZAR: Number(Number(rates.ZAR || fresh.pricing.ratesFromUsd?.ZAR || 17.5).toFixed(2)),
          CAD: Number(Number(rates.CAD || fresh.pricing.ratesFromUsd?.CAD || 1.4).toFixed(4)),
        };
        fresh.pricing.fxSource = source;
        fresh.pricing.fxUpdatedAt = new Date().toISOString();
        lastLiveFxSyncMs = Date.now();
        await savePlatformState(fresh);
        return fresh;
      }
    } catch {}
    finally {
      liveFxSyncPromise = null;
    }
    return state;
  })();
  return liveFxSyncPromise;
}
refreshLiveFxRatesIfStale(true).catch(() => {});
setInterval(() => { refreshLiveFxRatesIfStale(true).catch(() => {}); }, 60 * 60 * 1000).unref();

const PENDING_OUTBOX_PATH = path.join(__dirname, '.pending-outbox.json');
const pendingOutboxTimers = new Map();
function readPendingOutbox() {
  try {
    if (fs.existsSync(PENDING_OUTBOX_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(PENDING_OUTBOX_PATH, 'utf-8'));
      if (parsed && Array.isArray(parsed.jobs)) return parsed;
    }
  } catch {}
  return { jobs: [] };
}
function writePendingOutbox(store) {
  fs.writeFileSync(PENDING_OUTBOX_PATH, JSON.stringify(store, null, 2), 'utf-8');
}
async function dispatchPendingOutboxJob(jobId) {
  const store = readPendingOutbox();
  const idx = (store.jobs || []).findIndex((j) => j.jobId === jobId);
  if (idx === -1) return null;
  const [job] = store.jobs.splice(idx, 1);
  writePendingOutbox(store);
  pendingOutboxTimers.delete(jobId);
  return executeWebmailSend(job.payload);
}
function schedulePendingOutboxJob(job) {
  if (!job?.jobId) return;
  const waitMs = Math.max(0, Number(job.sendAt || 0) - Date.now());
  if (pendingOutboxTimers.has(job.jobId)) clearTimeout(pendingOutboxTimers.get(job.jobId));
  const timer = setTimeout(() => {
    dispatchPendingOutboxJob(job.jobId).catch((err) => console.warn('Undo Send dispatch error:', err.message));
  }, waitMs);
  pendingOutboxTimers.set(job.jobId, timer);
}
for (const job of (readPendingOutbox().jobs || [])) {
  schedulePendingOutboxJob(job);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, X-User-Id, X-Auth-Token, X-Payment-Reference',
      'Alt-Svc': 'clear',
    });
    return res.end();
  }

  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  try {
    if (pathname.startsWith('/sandbox-proxy')) {
      const targetPath = (pathname.slice('/sandbox-proxy'.length) || '/') + (url.search || '');
      const authUser = await getAuthUser(req);
      const isNonAdmin = Boolean(authUser && authUser.role !== 'admin');
      const cleanProxyPath = targetPath.split('?')[0];
      let sandboxGate = null;
      if (isNonAdmin && req.method === 'POST' && cleanProxyPath === '/sandboxes') {
        const pState = await loadPlatformState();
        sandboxGate = await requirePaidOrAdmin(req, res, { action: 'sandbox', amountUsd: pState.pricing.prices.sandbox, deferConsume: true });
        if (!sandboxGate.allowed) return;
      }
      const fwdHeaders = { Host: SANDBOX_HOST };
      const incomingApiKey = String(req.headers['x-api-key'] || '');
      const incomingAuth = String(req.headers['authorization'] || '');
      if (SANDBOX_API_KEY && (!incomingApiKey || incomingApiKey === 'env-managed')) {
        fwdHeaders['X-Api-Key'] = SANDBOX_API_KEY;
      } else if (incomingApiKey) {
        fwdHeaders['X-Api-Key'] = incomingApiKey;
      }
      if (SANDBOX_API_KEY && (!incomingAuth || incomingAuth === 'Bearer env-managed')) {
        fwdHeaders['Authorization'] = `Bearer ${SANDBOX_API_KEY}`;
      } else if (incomingAuth) {
        fwdHeaders['Authorization'] = incomingAuth;
      }
      if (req.headers['content-type']) fwdHeaders['Content-Type'] = req.headers['content-type'];
      if (req.headers['content-length']) fwdHeaders['Content-Length'] = req.headers['content-length'];
      if (req.headers['accept']) fwdHeaders['Accept'] = req.headers['accept'];

      const cleanProxyBase = targetPath.split('?')[0];
      const isKeysEndpoint = (req.method === 'GET' || req.method === 'POST') && (cleanProxyBase.endsWith('/keys') || cleanProxyBase === '/admin/tenants');
      const shouldFilterJson =
        isKeysEndpoint ||
        (isNonAdmin && (req.method === 'GET' || req.method === 'POST') && cleanProxyBase === '/sandboxes');

      const proxyReq = https.request(
        {
          hostname: SANDBOX_HOST,
          port: 443,
          path: targetPath,
          method: req.method,
          servername: SANDBOX_HOST,
          headers: fwdHeaders,
          lookup: (_host, opts, cb) => {
            if (typeof opts === 'function') return opts(null, STALWART_IP, 4);
            if (opts && opts.all) return cb(null, [{ address: STALWART_IP, family: 4 }]);
            return cb(null, STALWART_IP, 4);
          },
        },
        (proxyRes) => {
          const outHeaders = { ...proxyRes.headers };
          delete outHeaders['alt-svc'];
          outHeaders['Alt-Svc'] = 'clear';
          delete outHeaders['strict-transport-security'];
          delete outHeaders['connection'];
          delete outHeaders['keep-alive'];
          delete outHeaders['transfer-encoding'];
          delete outHeaders['upgrade'];
          delete outHeaders['access-control-allow-origin'];
          delete outHeaders['access-control-allow-methods'];
          delete outHeaders['access-control-allow-headers'];
          outHeaders['Access-Control-Allow-Origin'] = '*';
          outHeaders['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, PATCH, OPTIONS';
          outHeaders['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Api-Key, X-User-Id, X-Auth-Token, X-Payment-Reference';
          if (shouldFilterJson && proxyRes.statusCode >= 200 && proxyRes.statusCode < 300) {
            const chunks = [];
            proxyRes.on('data', (c) => chunks.push(c));
            proxyRes.on('end', async () => {
              try {
                const raw = Buffer.concat(chunks).toString('utf-8');
                let parsed = JSON.parse(raw || '[]');
                const pState = await loadPlatformState();
                const cleanPath = targetPath.split('?')[0];
                if (req.method === 'GET' && cleanPath === '/sandboxes' && Array.isArray(parsed)) {
                  const owned = pState.resources?.sandboxes || {};
                  parsed = parsed.filter((sb) => owned[sb.id] === authUser.id);
                } else if (req.method === 'GET' && cleanPath.endsWith('/keys') && Array.isArray(parsed)) {
                  if (isNonAdmin && authUser) {
                    const owned = pState.resources?.apiKeys || {};
                    parsed = parsed.filter((k) => owned[k.id] === authUser.id);
                  }
                  const deleted = pState.resources?.deletedApiKeys || {};
                  const saved = pState.resources?.savedApiKeys || {};
                  parsed = parsed
                    .filter((k) => !deleted[k.id])
                    .map((k) => {
                      const sk = saved[k.id];
                      return {
                        ...k,
                        fullKey: sk?.key || k.fullKey || '',
                        revoked_at: k.revoked_at || (sk?.revoked ? sk.revokedAt || new Date().toISOString() : null),
                      };
                    });
                } else if (req.method === 'POST' && cleanPath === '/sandboxes' && parsed?.id) {
                  if (sandboxGate?.consume) await sandboxGate.consume(parsed.id, parsed.name || parsed.id);
                  await recordResourceOwnership('sandboxes', parsed.id, authUser, {
                    name: parsed.name || parsed.id,
                    plan: 'sandbox',
                    amountUsd: sandboxGate?.prePaidSub ? 0 : pState.pricing.prices.sandbox,
                    paymentRef: sandboxGate?.payment?.reference,
                  });
                } else if (req.method === 'POST' && (cleanPath.endsWith('/keys') || cleanPath === '/admin/tenants')) {
                  const keyObj = cleanPath === '/admin/tenants' ? parsed?.key : parsed;
                  const rawSecret = keyObj?.api_key || (typeof keyObj?.key === 'string' ? keyObj.key : '');
                  if (keyObj?.id) {
                    if (authUser) await recordResourceOwnership('apiKeys', keyObj.id, authUser, { name: keyObj.name || parsed?.name || keyObj.id });
                    if (rawSecret) {
                      const stK = await loadPlatformState();
                      if (!stK.resources.unifiedKeys) stK.resources.unifiedKeys = {};
                      if (!stK.resources.savedApiKeys) stK.resources.savedApiKeys = {};
                      const kh = crypto.createHash('sha256').update(String(rawSecret)).digest('hex');
                      stK.resources.savedApiKeys[keyObj.id] = {
                        key: String(rawSecret),
                        tenantId: keyObj.tenant_id || parsed?.id || cleanPath.split('/')[3] || '',
                        userId: authUser?.id || '__admin__',
                        revoked: false,
                      };
                      stK.resources.unifiedKeys[kh] = {
                        id: keyObj.id,
                        userId: authUser?.id || '__admin__',
                        email: authUser?.email || ADMIN_EMAIL,
                        role: authUser?.role || 'admin',
                        name: keyObj.name || parsed?.name || keyObj.id,
                        revoked: false,
                      };
                      await savePlatformState(stK);
                    }
                  }
                }
                const outBuf = Buffer.from(JSON.stringify(parsed));
                delete outHeaders['content-length'];
                delete outHeaders['content-encoding'];
                outHeaders['Content-Length'] = String(outBuf.length);
                res.writeHead(proxyRes.statusCode || 200, outHeaders);
                res.end(outBuf);
              } catch {
                res.writeHead(proxyRes.statusCode || 200, outHeaders);
                res.end(Buffer.concat(chunks));
              }
            });
            return;
          }
          if (req.method === 'DELETE' && cleanProxyPath.startsWith('/sandboxes/') && proxyRes.statusCode >= 200 && proxyRes.statusCode < 300) {
            const deletedSbId = cleanProxyPath.slice('/sandboxes/'.length).split('/')[0];
            loadPlatformState().then((st) => {
              let changed = false;
              for (const sub of st.subscriptions || []) {
                if (sub.resourceKind === 'plans' && sub.boundResourceId === deletedSbId) {
                  sub.boundResourceId = null;
                  sub.boundAction = null;
                  sub.boundResourceName = null;
                  changed = true;
                }
              }
              if (changed) return savePlatformState(st);
            }).catch(() => {});
          }
          res.writeHead(proxyRes.statusCode || 200, outHeaders);
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', (err) => {
        if (!res.headersSent) sendJson(res, 502, { error: err.message });
        else res.end();
      });
      req.pipe(proxyReq);
      return;
    }

    if (req.method === 'GET' && pathname === '/healthz') {
      return sendJson(res, 200, { status: 'ok', mode: API_BASE.includes('dev') ? 'test' : 'production', markupUsd: MARKUP_USD, database: dbPool ? 'postgres' : 'local-json' });
    }

    // --- Platform Authentication (Sign Up / Sign In / Email Verification / Password Reset) ---
    const SYSTEM_MAIL_USER = process.env.SYSTEM_MAIL_USER || 'noreply@iecloudbase.com';
    const SYSTEM_MAIL_PASS = process.env.SYSTEM_MAIL_PASS || '4Ada5ake@';
    const IECLOUDBASE_LOGO_URL = 'https://raw.githubusercontent.com/ieenterprises/logo/main/Company%20Logo%203.png';

    async function sendSystemBrandedEmail({ to, subject, heading, introHtml, ctaLabel, ctaUrl, footerText }) {
      const { auth, accountId } = await userJmapSession(SYSTEM_MAIL_USER, SYSTEM_MAIL_PASS);
      const setupResp = await userJmapCall(
        auth,
        [
          ['Mailbox/get', { accountId }, 'm0'],
          ['Identity/get', { accountId }, 'i0'],
        ],
        ['urn:ietf:params:jmap:submission'],
      );
      const folders = setupResp[0]?.[1]?.list || [];
      const sentBox = folders.find((f) => f.role === 'sent') || folders[0];
      const identities = setupResp[1]?.[1]?.list || [];
      const identityId = identities[0]?.id;
      const htmlBody = `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#f8fafc;padding:32px 16px;color:#0f172a;">
          <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;box-shadow:0 8px 24px rgba(15,23,42,0.06);">
            <div style="padding:22px 28px;border-bottom:1px solid #f1f5f9;display:flex;align-items:center;gap:12px;">
              <img src="${IECLOUDBASE_LOGO_URL}" alt="ieCloudbase" style="width:40px;height:40px;border-radius:50%;object-fit:contain;border:1px solid #e2e8f0;" />
              <div>
                <div style="font-size:17px;font-weight:800;color:#0f172a;">ieCloudbase</div>
                <div style="font-size:12px;color:#64748b;">Cloud Platform · ieEnterprises</div>
              </div>
            </div>
            <div style="padding:26px 28px;">
              <h2 style="margin:0 0 12px;font-size:20px;font-weight:800;color:#0f172a;">${heading}</h2>
              <div style="font-size:14px;line-height:1.6;color:#334155;">${introHtml}</div>
              ${ctaLabel && ctaUrl ? `<div style="margin:24px 0;"><a href="${ctaUrl}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:12px 22px;border-radius:8px;">${ctaLabel}</a></div>` : ''}
              ${ctaUrl ? `<div style="font-size:12px;color:#64748b;word-break:break-all;">Or copy and paste this link: <a href="${ctaUrl}" style="color:#2563eb;">${ctaUrl}</a></div>` : ''}
            </div>
            <div style="padding:14px 28px;background:#f8fafc;border-top:1px solid #f1f5f9;font-size:12px;color:#64748b;">
              ${footerText || 'Sent by ieCloudbase (noreply@iecloudbase.com). If you did not request this email, you can safely ignore it.'}
            </div>
          </div>
        </div>`;
      const plainText = `${heading}\n\n${introHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}${ctaUrl ? `\n\n${ctaLabel}: ${ctaUrl}` : ''}`;
      const emailCreateObj = {
        from: [{ name: 'ieCloudbase', email: SYSTEM_MAIL_USER }],
        to: [{ email: to.toLowerCase() }],
        subject,
        keywords: { $seen: true },
        mailboxIds: sentBox ? { [sentBox.id]: true } : {},
        bodyValues: {
          textPart: { value: plainText, charset: 'utf-8' },
          htmlPart: { value: htmlBody, charset: 'utf-8' },
        },
        textBody: [{ partId: 'textPart', type: 'text/plain' }],
        htmlBody: [{ partId: 'htmlPart', type: 'text/html' }],
      };
      const sendResp = await userJmapCall(
        auth,
        [
          ['Email/set', { accountId, create: { e1: emailCreateObj } }, 's0'],
          ['EmailSubmission/set', { accountId, create: { sub1: { emailId: '#e1', ...(identityId ? { identityId } : {}) } } }, 's1'],
        ],
        ['urn:ietf:params:jmap:submission'],
      );
      const notCreated = sendResp[1]?.[1]?.notCreated || sendResp[0]?.[1]?.notCreated;
      if (notCreated && Object.keys(notCreated).length > 0) {
        throw new Error(JSON.stringify(notCreated));
      }
    }

    function getAppPublicOrigin(req, body) {
      const candidate = String(body?.appUrl || req.headers.origin || '').trim().replace(/\/+$/, '');
      if (candidate.startsWith('http://') || candidate.startsWith('https://')) return candidate;
      return 'https://iecloudbase.apps.iecloudbase.com';
    }

    if (req.method === 'POST' && pathname === '/auth/signup') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const name = String(body.name || '').trim() || email.split('@')[0];
      const password = String(body.password || '');
      if (!email || !email.includes('@')) return sendJson(res, 400, { error: 'Valid email is required' });
      if (password.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters' });
      const state = await loadPlatformState();
      if (state.users.some((u) => u.email === email)) {
        return sendJson(res, 409, { error: 'An account with this email already exists' });
      }
      const verifyToken = crypto.randomBytes(24).toString('hex');
      const user = {
        id: 'usr_' + crypto.randomBytes(6).toString('hex'),
        email,
        name,
        role: 'user',
        emailVerified: false,
        verifyToken,
        verifyExpiresAt: Date.now() + 24 * 3600 * 1000,
        passwordHash: hashPlatformPassword(password),
        createdAt: new Date().toISOString(),
      };
      state.users.push(user);
      await savePlatformState(state);
      const origin = getAppPublicOrigin(req, body);
      const verifyUrl = `${origin}/?verifyToken=${encodeURIComponent(verifyToken)}`;
      try {
        await sendSystemBrandedEmail({
          to: email,
          subject: 'Verify your ieCloudbase account',
          heading: `Welcome to ieCloudbase, ${name}!`,
          introHtml: `<p>Thank you for creating your ieCloudbase account. Please verify your email address (<strong>${email}</strong>) before signing in.</p>`,
          ctaLabel: 'Verify Your Account',
          ctaUrl: verifyUrl,
        });
      } catch (mailErr) {
        console.error('Signup verification email error:', mailErr?.message || mailErr);
      }
      return sendJson(res, 201, {
        requiresVerification: true,
        email: user.email,
        message: `Verification email sent to ${user.email} from ${SYSTEM_MAIL_USER}. Please click "Verify Your Account" in the email, then sign in.`,
      });
    }

    if (req.method === 'POST' && pathname === '/auth/verify-email') {
      const body = await readBody(req);
      const token = String(body.token || '').trim();
      if (!token) return sendJson(res, 400, { error: 'Verification token is required' });
      const state = await loadPlatformState();
      const already = state.users.find((u) => u.lastVerifiedToken === token && u.emailVerified === true);
      if (already) {
        return sendJson(res, 200, { verified: true, email: already.email, message: 'Your account is verified! You can now sign in.' });
      }
      const user = state.users.find((u) => u.verifyToken === token && Number(u.verifyExpiresAt || 0) > Date.now());
      if (!user) return sendJson(res, 400, { error: 'Invalid or expired verification link' });
      user.emailVerified = true;
      user.lastVerifiedToken = token;
      delete user.verifyToken;
      delete user.verifyExpiresAt;
      await savePlatformState(state);
      return sendJson(res, 200, { verified: true, email: user.email, message: 'Your account has been verified! You can now sign in.' });
    }

    if (req.method === 'POST' && pathname === '/auth/resend-verification') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!email) return sendJson(res, 400, { error: 'Email is required' });
      const state = await loadPlatformState();
      const user = state.users.find((u) => u.email === email);
      if (user && user.emailVerified === false) {
        user.verifyToken = crypto.randomBytes(24).toString('hex');
        user.verifyExpiresAt = Date.now() + 24 * 3600 * 1000;
        await savePlatformState(state);
        const origin = getAppPublicOrigin(req, body);
        const verifyUrl = `${origin}/?verifyToken=${encodeURIComponent(user.verifyToken)}`;
        await sendSystemBrandedEmail({
          to: email,
          subject: 'Verify your ieCloudbase account',
          heading: `Verify your ieCloudbase email`,
          introHtml: `<p>Click the button below to verify <strong>${email}</strong> and activate your ieCloudbase account.</p>`,
          ctaLabel: 'Verify Your Account',
          ctaUrl: verifyUrl,
        });
      }
      return sendJson(res, 200, { sent: true, message: `If ${email} is pending verification, a new verification email has been sent from ${SYSTEM_MAIL_USER}.` });
    }

    if (req.method === 'POST' && pathname === '/auth/forgot-password') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!email || !email.includes('@')) return sendJson(res, 400, { error: 'Valid email is required' });
      const state = await loadPlatformState();
      const user = state.users.find((u) => u.email === email);
      if (user) {
        const resetToken = crypto.randomBytes(24).toString('hex');
        user.resetToken = resetToken;
        user.resetExpiresAt = Date.now() + 3600 * 1000;
        await savePlatformState(state);
        const origin = getAppPublicOrigin(req, body);
        const resetUrl = `${origin}/?resetToken=${encodeURIComponent(resetToken)}`;
        try {
          await sendSystemBrandedEmail({
            to: email,
            subject: 'Reset your ieCloudbase password',
            heading: 'Password Reset Request',
            introHtml: `<p>We received a request to reset the password for your ieCloudbase account. Click the button below to verify your email and set a new password.</p>`,
            ctaLabel: 'Change Password',
            ctaUrl: resetUrl,
          });
        } catch (mailErr) {
          console.error('Forgot password email error:', mailErr?.message || mailErr);
        }
      }
      return sendJson(res, 200, { sent: true, message: `If an account exists for ${email}, a password reset email has been sent from ${SYSTEM_MAIL_USER}.` });
    }

    if (req.method === 'POST' && pathname === '/auth/reset-password/verify-email') {
      const body = await readBody(req);
      const token = String(body.token || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      if (!token || !email) return sendJson(res, 400, { error: 'Reset token and email are required' });
      const state = await loadPlatformState();
      const user = state.users.find((u) => u.email === email && u.resetToken === token && Number(u.resetExpiresAt || 0) > Date.now());
      if (!user) return sendJson(res, 400, { error: 'Email not found in Authentication records or reset link is invalid/expired.' });
      return sendJson(res, 200, { valid: true, email: user.email, name: user.name });
    }

    if (req.method === 'POST' && pathname === '/auth/reset-password/complete') {
      const body = await readBody(req);
      const token = String(body.token || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const newPassword = String(body.newPassword || '');
      if (!token || !email) return sendJson(res, 400, { error: 'Reset token and email are required' });
      if (newPassword.length < 6) return sendJson(res, 400, { error: 'New password must be at least 6 characters' });
      const state = await loadPlatformState();
      const user = state.users.find((u) => u.email === email && u.resetToken === token && Number(u.resetExpiresAt || 0) > Date.now());
      if (!user) return sendJson(res, 400, { error: 'Invalid or expired reset session.' });
      user.passwordHash = hashPlatformPassword(newPassword);
      user.emailVerified = true;
      delete user.resetToken;
      delete user.resetExpiresAt;
      for (const [tok, sess] of Object.entries(state.sessions || {})) {
        if (sess.userId === user.id) delete state.sessions[tok];
      }
      await savePlatformState(state);
      try {
        await sendSystemBrandedEmail({
          to: user.email,
          subject: 'Your ieCloudbase password was changed',
          heading: 'Password Changed Successfully',
          introHtml: `<p>Your password for <strong>${user.email}</strong> has been updated. You can now sign in with your new password.</p>`,
          ctaLabel: 'Sign In to ieCloudbase',
          ctaUrl: getAppPublicOrigin(req, body),
        });
      } catch {}
      return sendJson(res, 200, { updated: true, message: 'Your password has been changed! You can now sign in with your new password.' });
    }

    if (req.method === 'POST' && pathname === '/auth/login') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) return sendJson(res, 400, { error: 'Email and password are required' });
      const state = await loadPlatformState();
      const user = state.users.find((u) => u.email === email);
      if (!user || !verifyPlatformPassword(password, user.passwordHash)) {
        return sendJson(res, 401, { error: 'Invalid email or password' });
      }
      if (user.suspended) {
        return sendJson(res, 403, { error: 'Your account has been suspended by an administrator. Please contact support.' });
      }
      if (user.role !== 'admin' && user.emailVerified === false) {
        return sendJson(res, 403, {
          error: 'Please verify your email address before signing in. Check your inbox or click Resend Verification Email.',
          requiresVerification: true,
          email: user.email,
        });
      }
      const token = crypto.randomBytes(24).toString('hex');
      state.sessions[token] = { userId: user.id, email: user.email, role: user.role, expiresAt: Date.now() + 30 * 86400 * 1000 };
      await savePlatformState(state);
      return sendJson(res, 200, { token, user: { id: user.id, email: user.email, name: user.name, role: user.role } });
    }

    if (req.method === 'GET' && pathname === '/auth/me') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
      return sendJson(res, 200, { user: { id: user.id, email: user.email, name: user.name, role: user.role } });
    }

    if (req.method === 'PUT' && pathname === '/auth/me') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
      const body = await readBody(req);
      const state = await loadPlatformState();
      const target = state.users.find((u) => u.id === user.id);
      if (!target) return sendJson(res, 404, { error: 'User not found' });

      const nextName = body.name !== undefined ? String(body.name).trim() : target.name;
      const nextEmail = body.email !== undefined ? String(body.email).trim().toLowerCase() : target.email;
      if (!nextEmail || !nextEmail.includes('@')) return sendJson(res, 400, { error: 'Valid email is required' });
      if (nextEmail !== target.email && state.users.some((u) => u.email === nextEmail && u.id !== target.id)) {
        return sendJson(res, 409, { error: 'Email is already in use by another account' });
      }
      if (body.password) {
        if (String(body.password).length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters' });
        target.passwordHash = hashPlatformPassword(String(body.password));
      }
      target.name = nextName || target.name;
      target.email = nextEmail;
      for (const s of Object.values(state.sessions || {})) {
        if (s.userId === target.id) s.email = nextEmail;
      }
      for (const sub of state.subscriptions || []) {
        if (sub.userId === target.id) sub.email = nextEmail;
      }
      for (const p of state.payments || []) {
        if (p.userId === target.id) p.email = nextEmail;
      }
      await savePlatformState(state);
      return sendJson(res, 200, { user: { id: target.id, email: target.email, name: target.name, role: target.role } });
    }

    if (req.method === 'DELETE' && pathname === '/auth/me') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not authenticated' });
      if (user.role === 'admin') return sendJson(res, 403, { error: 'Primary Admin account cannot be deleted' });
      const state = await loadPlatformState();

      // 1. Delete owned Dokploy services & projects
      for (const [svcId, owner] of Object.entries(state.resources?.services || {})) {
        if (owner !== user.id) continue;
        try { await dokploy('/api/application.delete', { method: 'POST', body: JSON.stringify({ applicationId: svcId }) }); } catch {}
        try { await dokploy('/api/postgres.remove', { method: 'POST', body: JSON.stringify({ postgresId: svcId }) }); } catch {}
        try { await dokploy('/api/redis.remove', { method: 'POST', body: JSON.stringify({ redisId: svcId }) }); } catch {}
        delete state.resources.services[svcId];
      }
      for (const [projId, owner] of Object.entries(state.resources?.projects || {})) {
        if (owner !== user.id) continue;
        try { await dokploy('/api/project.remove', { method: 'POST', body: JSON.stringify({ projectId: projId }) }); } catch {}
        delete state.resources.projects[projId];
      }

      // 2. Delete owned Sandboxes
      for (const [sbId, owner] of Object.entries(state.resources?.sandboxes || {})) {
        if (owner !== user.id) continue;
        try {
          if (SANDBOX_API_KEY) {
            await fetch(`${SANDBOX_API_BASE}/sandboxes/${encodeURIComponent(sbId)}`, {
              method: 'DELETE',
              headers: { 'X-Api-Key': SANDBOX_API_KEY },
            });
          }
        } catch {}
        delete state.resources.sandboxes[sbId];
      }

      // 3. Delete owned Email Mailboxes & Custom Domains in Stalwart
      try {
        const [domResp, accResp] = await stalwartJmap([['x:Domain/get', {}, 'd0'], ['x:Account/get', {}, 'a0']]);
        const allDoms = domResp?.[1]?.list || [];
        const allAccs = accResp?.[1]?.list || [];
        for (const [addr, owner] of Object.entries(state.resources?.mailboxes || {})) {
          if (owner !== user.id) continue;
          const local = addr.split('@')[0];
          const acc = allAccs.find((a) => a.name === local || `${a.name}@${allDoms.find((d) => d.id === a.domainId)?.name || ''}`.toLowerCase() === addr);
          if (acc) try { await stalwartJmap([['x:Account/set', { destroy: [acc.id] }, 'a1']]); } catch {}
          delete state.resources.mailboxes[addr];
        }
        for (const [domName, owner] of Object.entries(state.resources?.emailDomains || {})) {
          if (owner !== user.id || domName === 'iecloudbase.com') continue;
          const domObj = allDoms.find((d) => String(d.name || '').toLowerCase() === domName);
          if (domObj) try { await stalwartJmap([['x:Domain/set', { destroy: [domObj.id] }, 'd1']]); } catch {}
          delete state.resources.emailDomains[domName];
        }
      } catch {}

      // 4. Clean up all remaining ownership maps, git configs, subscriptions, payments, sessions, and user record
      for (const bucket of Object.keys(state.resources || {})) {
        for (const [k, owner] of Object.entries(state.resources[bucket] || {})) {
          if (owner === user.id) delete state.resources[bucket][k];
        }
      }
      if (state.gitConfigs) delete state.gitConfigs[user.id];
      state.subscriptions = (state.subscriptions || []).filter((s) => s.userId !== user.id);
      state.payments = (state.payments || []).filter((p) => p.userId !== user.id);
      for (const [tok, sess] of Object.entries(state.sessions || {})) {
        if (sess.userId === user.id) delete state.sessions[tok];
      }
      state.users = (state.users || []).filter((u) => u.id !== user.id);
      await savePlatformState(state);
      return sendJson(res, 200, { deleted: true });
    }

    if (req.method === 'POST' && pathname === '/auth/logout') {
      const token = String(req.headers['x-auth-token'] || '').trim();
      if (token) {
        const state = await loadPlatformState();
        delete state.sessions[token];
        await savePlatformState(state);
      }
      return sendJson(res, 200, { ok: true });
    }

    // --- Billing, Paystack Checkout, Dynamic Pricing & Auto-Suspend ---
    if (req.method === 'GET' && pathname === '/billing/config') {
      const state = await refreshLiveFxRatesIfStale();
      return sendJson(res, 200, {
        publicKey: PAYSTACK_PUBLIC_KEY,
        pricing: state.pricing,
        supportedCurrencies: Object.keys(state.pricing.ratesFromUsd || { USD: 1, NGN: state.pricing.usdToNgn || 1364 }),
      });
    }

    if (req.method === 'POST' && pathname === '/billing/initialize') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      if (!PAYSTACK_SECRET_KEY) return sendJson(res, 500, { error: 'PAYSTACK_SECRET_KEY is not configured on the server' });
      const body = await readBody(req);
      const state = await refreshLiveFxRatesIfStale();
      const amountUsd = Math.max(0.5, Number(body.amountUsd || 0));
      const settlement = (state.pricing.settlementCurrency || 'NGN').toUpperCase();
      const bufferMult = 1 + (Number(state.pricing.fxBufferPct || 0) / 100);
      const amountMajor = settlement === 'USD'
        ? Number((amountUsd).toFixed(2))
        : Math.ceil(amountUsd * bufferMult * Number(state.pricing.usdToNgn || 1364));
      const amountSubunits = Math.round(amountMajor * 100);
      const reference = `IEC_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
      const psRes = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: user.email,
          amount: amountSubunits,
          currency: settlement,
          reference,
          metadata: {
            userId: user.id,
            action: body.action || 'service',
            description: body.description || 'ieCloudbase Service',
            amountUsd,
          },
        }),
      });
      const psData = await psRes.json().catch(() => ({}));
      if (!psRes.ok || !psData?.status) {
        return sendJson(res, 400, { error: psData?.message || 'Paystack initialization failed' });
      }
      return sendJson(res, 200, {
        reference,
        authorization_url: psData.data.authorization_url,
        access_code: psData.data.access_code,
        amountUsd,
        amountCharged: amountMajor,
        currencyCharged: settlement,
      });
    }

    if (req.method === 'POST' && pathname === '/billing/verify') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      const body = await readBody(req);
      const reference = String(body.reference || '').trim();
      if (!reference) return sendJson(res, 400, { error: 'reference is required' });
      const vr = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
        headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
      });
      const vd = await vr.json().catch(() => ({}));
      if (!vr.ok || vd?.data?.status !== 'success') {
        return sendJson(res, 402, { error: vd?.data?.gateway_response || vd?.message || 'Paystack verification failed' });
      }
      const state = await loadPlatformState();
      let pay = state.payments.find((p) => p.reference === reference);
      if (!pay) {
        const meta = vd.data.metadata || {};
        pay = {
          id: 'pay_' + crypto.randomBytes(6).toString('hex'),
          reference,
          userId: user.id,
          email: user.email,
          action: body.action || meta.action || 'service',
          description: body.description || meta.description || 'ieCloudbase Charge',
          amountUsd: Number(body.amountUsd || meta.amountUsd || 0),
          currencyCharged: vd.data.currency || 'NGN',
          amountCharged: Number(vd.data.amount || 0) / 100,
          status: 'success',
          consumed: false,
          createdAt: new Date().toISOString(),
        };
        if ((body.action || meta.action) === 'topup') {
          const uTop = state.users.find((u) => u.id === user.id);
          if (uTop) uTop.creditsUsd = Number((Number(uTop.creditsUsd || 0) + Number(pay.amountUsd || 0)).toFixed(2));
          pay.consumed = true;
        }
        state.payments.unshift(pay);
        if (state.payments.length > 500) state.payments = state.payments.slice(0, 500);
        await savePlatformState(state);
      }
      const authObj = vd?.data?.authorization;
      if (authObj?.authorization_code && authObj?.reusable !== false) {
        const uRec = state.users.find((u) => u.id === user.id);
        if (uRec) {
          uRec.savedCard = {
            authorization_code: authObj.authorization_code,
            last4: String(authObj.last4 || ''),
            brand: String(authObj.card_type || authObj.brand || 'Card').trim(),
            expMonth: String(authObj.exp_month || ''),
            expYear: String(authObj.exp_year || ''),
            bank: String(authObj.bank || ''),
            email: String(vd?.data?.customer?.email || user.email),
            autoRenew: uRec.savedCard?.autoRenew !== false,
            updatedAt: new Date().toISOString(),
          };
          await savePlatformState(state);
        }
      }
      return sendJson(res, 200, { verified: true, reference, payment: pay, cardSaved: Boolean(authObj?.authorization_code) });
    }

    if (req.method === 'POST' && pathname === '/billing/card/toggle') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      const body = await readBody(req);
      const state = await loadPlatformState();
      const uRec = state.users.find((u) => u.id === user.id);
      if (!uRec) return sendJson(res, 404, { error: 'User not found' });
      if (body.remove) {
        delete uRec.savedCard;
      } else if (uRec.savedCard) {
        uRec.savedCard.autoRenew = Boolean(body.autoRenew);
      }
      await savePlatformState(state);
      return sendJson(res, 200, {
        savedCard: uRec.savedCard ? {
          last4: uRec.savedCard.last4,
          brand: uRec.savedCard.brand,
          expMonth: uRec.savedCard.expMonth,
          expYear: uRec.savedCard.expYear,
          autoRenew: uRec.savedCard.autoRenew !== false,
        } : null,
      });
    }

    if (req.method === 'GET' && pathname === '/billing/overview') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      const state = await loadPlatformState();
      const meRec = state.users.find((u) => u.id === user.id);
      const maskCard = meRec?.savedCard ? {
        last4: meRec.savedCard.last4,
        brand: meRec.savedCard.brand,
        expMonth: meRec.savedCard.expMonth,
        expYear: meRec.savedCard.expYear,
        autoRenew: meRec.savedCard.autoRenew !== false,
      } : null;
      const curMonth = new Date().toISOString().slice(0, 7);
      const userPays = state.payments.filter((p) => p.userId === user.id && p.status === 'success');
      const monthlyUsageUsd = user.role === 'admin'
        ? 0
        : userPays.filter((p) => String(p.createdAt || '').startsWith(curMonth) && p.action !== 'topup').reduce((s, p) => s + Number(p.amountUsd || 0), 0);
      const walletInfo = {
        creditsUsd: Number(meRec?.creditsUsd || 0),
        creditsUnlimited: user.role === 'admin',
        monthlyUsageUsd: Number(monthlyUsageUsd.toFixed(2)),
        monthlyLimitUsd: Number(meRec?.monthlyLimitUsd ?? 100),
        autoTopUp: meRec?.autoTopUp || { enabled: false, thresholdUsd: 5, amountUsd: 10 },
        invoiceDetails: meRec?.invoiceDetails || {
          name: meRec?.name || '',
          address: '',
          city: '',
          state: '',
          postal: '',
          country: 'NG',
          email: meRec?.email || user.email,
          taxId: '',
        },
      };
      if (user.role === 'admin') {
        const activeSubs = state.subscriptions.filter((s) => s.status === 'active');
        const mrrUsd = activeSubs.reduce((sum, s) => sum + Number(s.amountUsd || 0), 0);
        const totalRevenueUsd = state.payments.filter((p) => p.status === 'success').reduce((sum, p) => sum + Number(p.amountUsd || 0), 0);
        return sendJson(res, 200, {
          role: 'admin',
          mrrUsd: Number(mrrUsd.toFixed(2)),
          totalRevenueUsd: Number(totalRevenueUsd.toFixed(2)),
          userCount: state.users.length,
          users: state.users.map((u) => ({
            id: u.id,
            name: u.name,
            email: u.email,
            role: u.role,
            emailVerified: u.emailVerified !== false,
            suspended: Boolean(u.suspended),
            createdAt: u.createdAt,
          })),
          payments: state.payments,
          subscriptions: state.subscriptions,
          pricing: state.pricing,
          savedCard: maskCard,
          wallet: walletInfo,
        });
      }
      return sendJson(res, 200, {
        role: 'user',
        payments: state.payments.filter((p) => p.userId === user.id),
        subscriptions: state.subscriptions.filter((s) => s.userId === user.id),
        pricing: state.pricing,
        savedCard: maskCard,
        wallet: walletInfo,
      });
    }

    if (req.method === 'POST' && pathname === '/billing/limit') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      const body = await readBody(req);
      const limit = Math.max(5, Number(body.monthlyLimitUsd || 100));
      const state = await loadPlatformState();
      const uRec = state.users.find((u) => u.id === user.id);
      if (uRec) { uRec.monthlyLimitUsd = limit; await savePlatformState(state); }
      return sendJson(res, 200, { ok: true, monthlyLimitUsd: limit });
    }

    if (req.method === 'POST' && pathname === '/billing/auto-topup') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      const body = await readBody(req);
      const state = await loadPlatformState();
      const uRec = state.users.find((u) => u.id === user.id);
      if (uRec) {
        uRec.autoTopUp = {
          enabled: Boolean(body.enabled),
          thresholdUsd: Math.max(1, Number(body.thresholdUsd ?? uRec.autoTopUp?.thresholdUsd ?? 5)),
          amountUsd: Math.max(5, Number(body.amountUsd ?? uRec.autoTopUp?.amountUsd ?? 10)),
        };
        await savePlatformState(state);
      }
      return sendJson(res, 200, { ok: true, autoTopUp: uRec?.autoTopUp });
    }

    if (req.method === 'POST' && pathname === '/billing/invoice-details') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      const body = await readBody(req);
      const state = await loadPlatformState();
      const uRec = state.users.find((u) => u.id === user.id);
      if (uRec) {
        uRec.invoiceDetails = {
          name: String(body.name || '').trim(),
          address: String(body.address || '').trim(),
          city: String(body.city || '').trim(),
          state: String(body.state || '').trim(),
          postal: String(body.postal || '').trim(),
          country: String(body.country || 'NG').trim(),
          email: String(body.email || user.email).trim(),
          taxId: String(body.taxId || '').trim(),
        };
        await savePlatformState(state);
      }
      return sendJson(res, 200, { ok: true, invoiceDetails: uRec?.invoiceDetails });
    }

    if (req.method === 'PUT' && pathname === '/billing/pricing') {
      const user = await getAuthUser(req);
      if (!user || user.role !== 'admin') return sendJson(res, 403, { error: 'Admin access required' });
      const body = await readBody(req);
      const state = await loadPlatformState();
      if (body.usdToNgn !== undefined) state.pricing.usdToNgn = Math.max(100, Number(body.usdToNgn) || 1600);
      if (body.fxBufferPct !== undefined) state.pricing.fxBufferPct = Math.max(0, Math.min(25, Number(body.fxBufferPct) || 0));
      if (body.markupUsd !== undefined) state.pricing.markupUsd = Math.max(0, Number(body.markupUsd) || 5);
      if (body.aiTokenLimit !== undefined) state.pricing.aiTokenLimit = Math.max(100000, Number(body.aiTokenLimit) || 5000000);
      if (body.settlementCurrency) state.pricing.settlementCurrency = String(body.settlementCurrency).toUpperCase();
      if (body.prices && typeof body.prices === 'object') {
        state.pricing.prices = { ...state.pricing.prices, ...body.prices };
      }
      if (state.pricing.ratesFromUsd) state.pricing.ratesFromUsd.NGN = state.pricing.usdToNgn;
      await savePlatformState(state);
      return sendJson(res, 200, { saved: true, pricing: state.pricing });
    }

    if (req.method === 'POST' && pathname === '/admin/users/status') {
      const user = await getAuthUser(req);
      if (!user || user.role !== 'admin') return sendJson(res, 403, { error: 'Admin access required' });
      const body = await readBody(req);
      const targetId = String(body.userId || '').trim();
      const suspended = Boolean(body.suspended);
      const state = await loadPlatformState();
      const target = state.users.find((u) => u.id === targetId);
      if (!target) return sendJson(res, 404, { error: 'User not found' });
      if (target.role === 'admin') return sendJson(res, 400, { error: 'Cannot suspend admin account' });
      target.suspended = suspended;
      if (suspended && state.sessions) {
        for (const [tok, sess] of Object.entries(state.sessions)) {
          if (sess?.userId === target.id) delete state.sessions[tok];
        }
      }
      await savePlatformState(state);
      return sendJson(res, 200, { ok: true, userId: target.id, suspended: target.suspended });
    }

    if (req.method === 'POST' && pathname === '/admin/users/reset-password') {
      const user = await getAuthUser(req);
      if (!user || user.role !== 'admin') return sendJson(res, 403, { error: 'Admin access required' });
      const body = await readBody(req);
      const targetId = String(body.userId || '').trim();
      const newPassword = String(body.newPassword || '');
      if (newPassword.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters' });
      const state = await loadPlatformState();
      const target = state.users.find((u) => u.id === targetId);
      if (!target) return sendJson(res, 404, { error: 'User not found' });
      target.passwordHash = hashPlatformPassword(newPassword);
      if (state.sessions) {
        for (const [tok, sess] of Object.entries(state.sessions)) {
          if (sess?.userId === target.id) delete state.sessions[tok];
        }
      }
      await savePlatformState(state);
      return sendJson(res, 200, { ok: true, userId: target.id, email: target.email });
    }

    if (req.method === 'POST' && pathname === '/billing/autosuspend') {
      const user = await getAuthUser(req);
      if (!user || user.role !== 'admin') return sendJson(res, 403, { error: 'Admin access required' });
      const suspendedCount = await runAutoSuspendSweep();
      return sendJson(res, 200, { ok: true, suspendedCount });
    }

    if (req.method === 'POST' && pathname === '/billing/subscribe') {
      const state = await loadPlatformState();
      const body = await readBody(req);
      const planId = String(body.planId || 'starter').toLowerCase();
      const planPrices = {
        starter: state.pricing.prices.webStarter ?? 7,
        standard: state.pricing.prices.webStandard ?? 25,
        pro: state.pricing.prices.webPro ?? 85,
        dedicated: state.pricing.prices.webDedicated ?? 140,
        postgres: state.pricing.prices.postgres ?? 10.5,
        redis: state.pricing.prices.redis ?? 10,
        blueprint: state.pricing.prices.blueprint ?? 15,
        email_domain: state.pricing.prices.emailDomain ?? 4,
        sandbox: state.pricing.prices.sandbox ?? 5,
        ai_models: state.pricing.prices.aiModels ?? 15,
      };
      const amountUsd = planPrices[planId] ?? 7;
      const gate = await requirePaidOrAdmin(req, res, { action: `plan_${planId}`, amountUsd });
      if (!gate.allowed) return;
      const subId = 'plan_' + crypto.randomBytes(6).toString('hex');
      await recordResourceOwnership('plans', subId, gate.user, {
        name: `${planId.toUpperCase()} Plan`,
        plan: planId,
        amountUsd,
        paymentRef: gate.payment?.reference,
      });
      return sendJson(res, 201, { subscribed: true, planId, amountUsd, freeForAdmin: gate.isAdmin, paidWith: gate.paidWith || null });
    }

    const subDelMatch = pathname.match(/^\/billing\/subscriptions\/([^/]+)$/);
    if (subDelMatch && req.method === 'DELETE') {
      const user = await getAuthUser(req);
      if (!user) return sendJson(res, 401, { error: 'Sign in required' });
      const subId = decodeURIComponent(subDelMatch[1]);
      const state = await loadPlatformState();
      const idx = (state.subscriptions || []).findIndex((s) => s.id === subId);
      if (idx === -1) return sendJson(res, 404, { error: 'Subscription not found' });
      const sub = state.subscriptions[idx];
      if (user.role !== 'admin' && sub.userId !== user.id) {
        return sendJson(res, 403, { error: 'Access denied' });
      }
      if (sub.resourceKind === 'services' && sub.resourceId) {
        try { await dokploy('/api/application.stop', { method: 'POST', body: JSON.stringify({ applicationId: sub.resourceId }) }); } catch {}
        try { await dokploy('/api/postgres.stop', { method: 'POST', body: JSON.stringify({ postgresId: sub.resourceId }) }); } catch {}
      }
      state.subscriptions.splice(idx, 1);
      await savePlatformState(state);
      return sendJson(res, 200, { cancelled: true, id: subId });
    }

    // Search domain availability + apply markup
    if (req.method === 'GET' && pathname === '/reseller/search') {
      const rawQuery = (url.searchParams.get('q') || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (!rawQuery) return sendJson(res, 400, { error: 'Query q is required' });

      const baseName = rawQuery.includes('.') ? rawQuery.split('.')[0] : rawQuery;
      const candidates = rawQuery.includes('.')
        ? [rawQuery, ...TLDS.map((t) => `${baseName}.${t}`).filter((d) => d !== rawQuery)]
        : TLDS.map((t) => `${baseName}.${t}`);

      const data = await namecom('/v4/domains:checkAvailability', {
        method: 'POST',
        body: JSON.stringify({ domainNames: candidates.slice(0, 6) }),
      });

      const pState = await loadPlatformState();
      const deletedMap = pState.resources?.deletedDomains || {};

      const results = [];
      for (const r of (data?.results || [])) {
        const dKey = String(r.domainName || '').toLowerCase();
        const delInfo = deletedMap[dKey];
        let purchasable = Boolean(r.purchasable);
        let wholesale = typeof r.purchasePrice === 'number' ? r.purchasePrice : null;
        let renewalPrice = r.renewalPrice ?? null;
        if (!purchasable && delInfo) {
          purchasable = true;
          if (wholesale == null) wholesale = typeof delInfo.wholesalePrice === 'number' ? delInfo.wholesalePrice : (typeof r.renewalPrice === 'number' ? r.renewalPrice : 10.99);
          if (renewalPrice == null) renewalPrice = wholesale;
        }
        const retail = wholesale != null ? Number((wholesale + MARKUP_USD).toFixed(2)) : null;
        results.push({
          domainName: r.domainName,
          purchasable,
          premium: Boolean(r.premium),
          wholesalePrice: wholesale,
          markupUsd: MARKUP_USD,
          retailPrice: retail,
          renewalPrice,
        });
      }

      return sendJson(res, 200, { results });
    }

    // List registered domains (isolated per user for non-admins)
    if (req.method === 'GET' && pathname === '/reseller/domains') {
      const authUser = await getAuthUser(req);
      const data = await namecom('/v4/domains');
      const pState = await loadPlatformState();
      const deletedMap = pState.resources?.deletedDomains || {};
      let list = (data?.domains || []).filter((d) => !deletedMap[String(d.domainName || '').toLowerCase()]);
      if (authUser && authUser.role !== 'admin') {
        const owned = pState.resources?.domains || {};
        list = list.filter((d) => owned[String(d.domainName || '').toLowerCase()] === authUser.id);
      }
      return sendJson(res, 200, { domains: list });
    }

    // Register a domain (Dev/Test environment)
    if (req.method === 'POST' && pathname === '/reseller/register') {
      const body = await readBody(req);
      if (!body.domainName) return sendJson(res, 400, { error: 'domainName is required' });
      const payload = {
        domain: { domainName: body.domainName },
        years: body.years || 1,
      };
      if (typeof body.purchasePrice === 'number') {
        payload.purchasePrice = body.purchasePrice;
      }
      const data = await namecom('/v4/domains', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      return sendJson(res, 201, data);
    }

    // Complete Domain Cart Checkout (Verifies Payment Gateway -> Registers Domains)
    if (req.method === 'POST' && pathname === '/reseller/checkout') {
      const body = await readBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) return sendJson(res, 400, { error: 'Your cart is empty' });

      const authUser = await getAuthUser(req);
      const isNonAdmin = Boolean(authUser && authUser.role !== 'admin');
      const gateway = (process.env.PAYMENT_GATEWAY || (PAYSTACK_SECRET_KEY ? 'paystack' : 'sandbox')).toLowerCase();
      // Live payment gateway verification for non-admin users (or when gateway=paystack + reference provided)
      if ((isNonAdmin || gateway === 'paystack') && PAYSTACK_SECRET_KEY) {
        const payRef = body.paymentReference || String(req.headers['x-payment-reference'] || '').trim();
        if (!payRef && isNonAdmin) {
          return sendJson(res, 402, { error: 'Paystack payment is required for domain checkout', paymentRequired: true, action: 'domain_checkout', amountUsd: Number(body.totalUsd || 15) });
        }
        if (payRef) {
          const vr = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(payRef)}`, {
            headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
          });
          const vd = await vr.json().catch(() => ({}));
          if (!vr.ok || vd?.data?.status !== 'success') {
            return sendJson(res, 402, { error: 'Payment verification failed with Paystack' });
          }
        }
      } else if (gateway === 'stripe' && process.env.STRIPE_SECRET_KEY && body.paymentIntentId) {
        const vr = await fetch(`https://api.stripe.com/v1/payment_intents/${encodeURIComponent(body.paymentIntentId)}`, {
          headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
        });
        const vd = await vr.json().catch(() => ({}));
        if (!vr.ok || vd?.status !== 'succeeded') {
          return sendJson(res, 402, { error: 'Payment verification failed with Stripe' });
        }
      } else if (gateway === 'flutterwave' && process.env.FLUTTERWAVE_SECRET_KEY && body.transactionId) {
        const vr = await fetch(`https://api.flutterwave.com/v3/transactions/${encodeURIComponent(body.transactionId)}/verify`, {
          headers: { Authorization: `Bearer ${process.env.FLUTTERWAVE_SECRET_KEY}` },
        });
        const vd = await vr.json().catch(() => ({}));
        if (!vr.ok || vd?.data?.status !== 'successful') {
          return sendJson(res, 402, { error: 'Payment verification failed with Flutterwave' });
        }
      }

      const registeredDomains = [];
      const preState = await loadPlatformState();
      for (const item of items) {
        const domainName = String(item.domainName || '').trim();
        if (!domainName) continue;
        const domKey = domainName.toLowerCase();
        const years = Math.max(1, Math.min(10, parseInt(item.years || '1', 10) || 1));
        const wasDeleted = Boolean(preState.resources?.deletedDomains?.[domKey]);
        let regData = null;
        if (wasDeleted) {
          // Domain is still held in our Name.com account after local deletion; re-assign & restore it
          try {
            regData = await namecom(`/v4/domains/${encodeURIComponent(domainName)}`);
          } catch {
            regData = null;
          }
          if (regData && regData.domainName) {
            regData = { domain: regData };
            const s = await loadPlatformState();
            if (s.resources?.deletedDomains) {
              delete s.resources.deletedDomains[domKey];
              await savePlatformState(s);
            }
          }
        }
        if (!regData) {
          const payload = {
            domain: { domainName },
            years,
          };
          if (typeof item.wholesalePrice === 'number') {
            payload.purchasePrice = item.wholesalePrice * years;
          }
          regData = await namecom('/v4/domains', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
        }
        registeredDomains.push({
          domainName,
          years,
          domain: regData?.domain || { domainName },
        });
        await recordResourceOwnership('domains', domainName.toLowerCase(), authUser, { name: domainName, plan: 'domain', amountUsd: Number(body.totalUsd || 0) });
        // If user selected ieCloudbase Mail add-on during domain purchase, auto-provision the domain in Email Hosting
        if (body.addons?.customEmail) {
          try {
            const domResp = await stalwartJmap([['x:Domain/get', {}, 'd0']]);
            const existingMailDom = (domResp[0]?.[1]?.list || []).find((d) => (d.name || '').toLowerCase() === domainName.toLowerCase());
            if (!existingMailDom) {
              await stalwartJmap([['x:Domain/set', { create: { d1: { name: domainName.toLowerCase(), enable: true } } }, 'd1']]);
            }
            await recordResourceOwnership('emailDomains', domainName.toLowerCase(), authUser, { name: domainName.toLowerCase(), plan: 'email-addon', amountUsd: 4.00 });
          } catch {}
        }
      }

      const orderId = 'ORD-' + Date.now().toString(36).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
      return sendJson(res, 201, {
        ok: true,
        orderId,
        gateway,
        paymentMethod: body.paymentMethod || 'card',
        totalUsd: body.totalUsd || 0,
        registeredDomains,
        completedAt: new Date().toISOString(),
      });
    }

    if (req.method === 'POST' && pathname === '/reseller/brokerage-offer') {
      const body = await readBody(req);
      const domainName = (body.domainName || '').trim();
      const offerUsd = parseFloat(body.offerUsd || '0');
      if (!domainName || !(offerUsd > 0)) return sendJson(res, 400, { error: 'Valid domain and offer amount required' });
      return sendJson(res, 201, {
        ok: true,
        domainName,
        offerUsd,
        reference: 'BRK-' + Date.now().toString(36).toUpperCase(),
      });
    }

    // DNS Records: GET /reseller/domains/:domain/records
    const dnsListMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/records$/);
    if (dnsListMatch && req.method === 'GET') {
      const domain = decodeURIComponent(dnsListMatch[1]);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/records`);
      return sendJson(res, 200, { records: data?.records || [] });
    }

    // DNS Records: POST /reseller/domains/:domain/records
    if (dnsListMatch && req.method === 'POST') {
      const domain = decodeURIComponent(dnsListMatch[1]);
      const body = await readBody(req);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/records`, {
        method: 'POST',
        body: JSON.stringify({
          host: body.host ?? '',
          type: body.type || 'A',
          answer: body.answer,
          ttl: parseInt(body.ttl || '300', 10),
        }),
      });
      return sendJson(res, 201, data);
    }

    // DNS Records: PUT /reseller/domains/:domain/records/:id
    const dnsDelMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/records\/(\d+)$/);
    if (dnsDelMatch && req.method === 'PUT') {
      const domain = decodeURIComponent(dnsDelMatch[1]);
      const id = dnsDelMatch[2];
      const body = await readBody(req);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/records/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          host: body.host ?? '',
          type: body.type || 'A',
          answer: body.answer,
          ttl: parseInt(body.ttl || '300', 10),
          ...(body.priority != null ? { priority: parseInt(body.priority, 10) } : {}),
        }),
      });
      return sendJson(res, 200, data);
    }

    // DNS Records: DELETE /reseller/domains/:domain/records/:id
    if (dnsDelMatch && req.method === 'DELETE') {
      const domain = decodeURIComponent(dnsDelMatch[1]);
      const id = dnsDelMatch[2];
      await namecom(`/v4/domains/${encodeURIComponent(domain)}/records/${id}`, { method: 'DELETE' });
      return sendJson(res, 200, { deleted: true });
    }

    // Domain Details: GET /reseller/domains/:domain
    const domMatch = pathname.match(/^\/reseller\/domains\/([^/]+)$/);
    if (domMatch && req.method === 'GET') {
      const domain = decodeURIComponent(domMatch[1]);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}`);
      return sendJson(res, 200, data);
    }

    // Delete Domain Permanently: DELETE /reseller/domains/:domain
    if (domMatch && req.method === 'DELETE') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Authentication required' });
      const domain = decodeURIComponent(domMatch[1]).trim();
      const domKey = domain.toLowerCase();
      const pState = await loadPlatformState();
      const ownerId = pState.resources?.domains?.[domKey];
      if (authUser.role !== 'admin' && ownerId !== authUser.id) {
        return sendJson(res, 403, { error: 'You do not own this domain' });
      }
      // Best-effort: fetch renewal/purchase price, disable autorenew & unlock on Name.com, clear records
      let wholesalePrice = 10.99;
      try {
        const info = await namecom(`/v4/domains/${encodeURIComponent(domain)}`);
        if (typeof info?.renewalPrice === 'number') wholesalePrice = info.renewalPrice;
      } catch {}
      try { await namecom(`/v4/domains/${encodeURIComponent(domain)}:disableAutorenew`, { method: 'POST', body: '{}' }); } catch {}
      try { await namecom(`/v4/domains/${encodeURIComponent(domain)}:unlock`, { method: 'POST', body: '{}' }); } catch {}
      try {
        const recs = await namecom(`/v4/domains/${encodeURIComponent(domain)}/records`);
        for (const r of (recs?.records || [])) {
          try { await namecom(`/v4/domains/${encodeURIComponent(domain)}/records/${encodeURIComponent(r.id)}`, { method: 'DELETE' }); } catch {}
        }
      } catch {}

      if (!pState.resources) pState.resources = {};
      if (pState.resources.domains) delete pState.resources.domains[domKey];
      if (!pState.resources.deletedDomains) pState.resources.deletedDomains = {};
      pState.resources.deletedDomains[domKey] = {
        deletedAt: new Date().toISOString(),
        deletedBy: authUser.id,
        wholesalePrice,
      };
      if (Array.isArray(pState.domains)) {
        pState.domains = pState.domains.filter((d) => {
          const dn = String(d.domain || '').toLowerCase();
          return dn !== domKey && !dn.endsWith('.' + domKey);
        });
      }
      if (Array.isArray(pState.subscriptions)) {
        pState.subscriptions = pState.subscriptions.map((s) =>
          s.resourceKind === 'domains' && String(s.resourceId || '').toLowerCase() === domKey
            ? { ...s, status: 'cancelled' }
            : s
        );
      }
      await savePlatformState(pState);
      return sendJson(res, 200, { ok: true, deleted: true, domain });
    }

    // Domain Actions: autorenew, whois privacy, lock, renew, authCode, nameservers, contacts
    const domActionMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/(enableAutorenew|disableAutorenew|enableWhoisPrivacy|disableWhoisPrivacy|lock|unlock|renew|getAuthCode|setNameservers|setContacts)$/);
    if (domActionMatch && (req.method === 'POST' || req.method === 'GET')) {
      const domain = decodeURIComponent(domActionMatch[1]);
      const action = domActionMatch[2];
      const body = req.method === 'POST' ? await readBody(req) : null;
      const endpoint = action === 'getAuthCode'
        ? `/v4/domains/${encodeURIComponent(domain)}:getAuthCode`
        : `/v4/domains/${encodeURIComponent(domain)}:${action}`;
      const data = await namecom(endpoint, {
        method: action === 'getAuthCode' ? 'GET' : 'POST',
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return sendJson(res, 200, data || { ok: true });
    }

    // URL Forwarding: GET / POST / DELETE
    const urlFwdMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/url\/forwarding$/);
    if (urlFwdMatch && req.method === 'GET') {
      const domain = decodeURIComponent(urlFwdMatch[1]);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/url/forwarding`);
      return sendJson(res, 200, data || { urlForwarding: [] });
    }
    if (urlFwdMatch && req.method === 'POST') {
      const domain = decodeURIComponent(urlFwdMatch[1]);
      const body = await readBody(req);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/url/forwarding`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      return sendJson(res, 201, data);
    }
    const urlFwdDelMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/url\/forwarding\/(.+)$/);
    if (urlFwdDelMatch && req.method === 'DELETE') {
      const domain = decodeURIComponent(urlFwdDelMatch[1]);
      const host = decodeURIComponent(urlFwdDelMatch[2]);
      await namecom(`/v4/domains/${encodeURIComponent(domain)}/url/forwarding/${encodeURIComponent(host)}`, { method: 'DELETE' });
      return sendJson(res, 200, { deleted: true });
    }

    // Email Forwarding: GET / POST / DELETE
    const emailFwdMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/email\/forwarding$/);
    if (emailFwdMatch && req.method === 'GET') {
      const domain = decodeURIComponent(emailFwdMatch[1]);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/email/forwarding`);
      return sendJson(res, 200, data || { emailForwarding: [] });
    }
    if (emailFwdMatch && req.method === 'POST') {
      const domain = decodeURIComponent(emailFwdMatch[1]);
      const body = await readBody(req);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/email/forwarding`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      return sendJson(res, 201, data);
    }
    const emailFwdDelMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/email\/forwarding\/(.+)$/);
    if (emailFwdDelMatch && req.method === 'DELETE') {
      const domain = decodeURIComponent(emailFwdDelMatch[1]);
      const box = decodeURIComponent(emailFwdDelMatch[2]);
      await namecom(`/v4/domains/${encodeURIComponent(domain)}/email/forwarding/${encodeURIComponent(box)}`, { method: 'DELETE' });
      return sendJson(res, 200, { deleted: true });
    }

    // Vanity Nameservers (Nameserver Registration): GET / POST / DELETE
    const nsRegMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/vanity_nameservers$/);
    if (nsRegMatch && req.method === 'GET') {
      const domain = decodeURIComponent(nsRegMatch[1]);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/vanity_nameservers`);
      return sendJson(res, 200, data || { vanityNameservers: [] });
    }
    if (nsRegMatch && req.method === 'POST') {
      const domain = decodeURIComponent(nsRegMatch[1]);
      const body = await readBody(req);
      const data = await namecom(`/v4/domains/${encodeURIComponent(domain)}/vanity_nameservers`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      return sendJson(res, 201, data);
    }
    const nsRegDelMatch = pathname.match(/^\/reseller\/domains\/([^/]+)\/vanity_nameservers\/(.+)$/);
    if (nsRegDelMatch && req.method === 'DELETE') {
      const domain = decodeURIComponent(nsRegDelMatch[1]);
      const host = decodeURIComponent(nsRegDelMatch[2]);
      await namecom(`/v4/domains/${encodeURIComponent(domain)}/vanity_nameservers/${encodeURIComponent(host)}`, { method: 'DELETE' });
      return sendJson(res, 200, { deleted: true });
    }

    // =========================================================================
    // MAIL HOSTING (Stalwart v1.1 JMAP Admin API)
    // =========================================================================
    // EMAIL HOSTING (Stalwart JMAP: Domains, DKIM, Outbound Mode, Mailboxes, Aliases)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/mail/overview') {
      const responses = await stalwartJmap([
        ['x:Domain/get', {}, 'd0'],
        ['x:Account/get', {}, 'a0'],
        ['x:DkimSignature/get', {}, 'k0'],
        ['x:MtaOutboundStrategy/get', { ids: ['singleton'] }, 's0'],
        ['x:MtaRoute/get', {}, 'r0'],
      ]);
      const rawDomains = responses[0]?.[1]?.list || [];
      const rawAccounts = (responses[1]?.[1]?.list || []).filter((a) => a['@type'] === 'User');
      const rawDkim = responses[2]?.[1]?.list || [];
      const strategy = (responses[3]?.[1]?.list || [])[0] || {};
      const routes = responses[4]?.[1]?.list || [];

      const routeElse = strategy?.route?.else || '';
      const mxRoute = routes.find((r) => r['@type'] === 'Mx' || r.name === 'mx');
      const relayRoute = routes.find((r) => r['@type'] === 'Relay' || r.name === 'brevo');
      const isDirectMode = routeElse === 'mx' || routeElse === mxRoute?.id || !relayRoute;

      const domainById = Object.fromEntries(rawDomains.map((d) => [d.id, d.name]));
      const mailboxes = rawAccounts.map((a) => {
        const domName = domainById[a.domainId] || 'iecloudbase.com';
        const addr = a.name.includes('@') ? a.name : `${a.name}@${domName}`;
        const allEmails = Array.isArray(a.emails) ? a.emails : [];
        const aliases = allEmails.filter((e) => e.toLowerCase() !== addr.toLowerCase());
        const quotaBytes = a.quotas?.maxDiskQuota || 10 * 1024 * 1024 * 1024;
        return {
          id: a.id,
          username: a.name,
          address: addr,
          displayName: a.description || a.name,
          domain: domName,
          domainId: a.domainId,
          quota: quotaBytes,
          quotaBytes,
          aliases,
          enabled: a.enable !== false,
        };
      });

      const domains = rawDomains.map((d) => {
        const rsaDkim = rawDkim.find((k) => k.domainId === d.id && k['@type'] === 'Dkim1RsaSha256') || rawDkim.find((k) => k.domainId === d.id);
        const selector = rsaDkim?.selector || 'default';
        const pubKey = rsaDkim?.publicKey || '';
        const count = mailboxes.filter((m) => m.domain.toLowerCase() === (d.name || '').toLowerCase()).length;
        return {
          id: d.id,
          domain: d.name,
          name: d.name,
          description: d.description || 'Managed Email Domain',
          enabled: d.enable !== false,
          mailboxCount: count,
          dkimSelector: selector,
          dkimPublicKey: pubKey,
          dnsRecords: [
            { label: 'MX (Inbound Mail)', type: 'MX', host: '@', value: 'mail.iecloudbase.com', answer: 'mail.iecloudbase.com', priority: 10, ttl: 300 },
            { label: 'SPF (Sender Policy)', type: 'TXT', host: '@', value: 'v=spf1 mx a ip4:46.38.243.208 ~all', answer: 'v=spf1 mx a ip4:46.38.243.208 ~all', ttl: 300 },
            ...(pubKey ? [{ label: `DKIM (${selector})`, type: 'TXT', host: `${selector}._domainkey`, value: `v=DKIM1; k=rsa; p=${pubKey}`, answer: `v=DKIM1; k=rsa; p=${pubKey}`, ttl: 300 }] : []),
            { label: 'DMARC (Authentication Policy)', type: 'TXT', host: '_dmarc', value: `v=DMARC1; p=quarantine; rua=mailto:admin@${d.name}`, answer: `v=DMARC1; p=quarantine; rua=mailto:admin@${d.name}`, ttl: 300 },
          ],
        };
      });

      const authUser = await getAuthUser(req);
      if (authUser && authUser.role !== 'admin') {
        const pState = await loadPlatformState();
        const ownedDoms = pState.resources?.emailDomains || {};
        const ownedMbs = pState.resources?.mailboxes || {};
        const userDomains = domains.filter((d) => ownedDoms[String(d.domain || '').toLowerCase()] === authUser.id);
        const userMailboxes = mailboxes.filter((m) => ownedMbs[String(m.address || '').toLowerCase()] === authUser.id);
        return sendJson(res, 200, { outbound: null, domains: userDomains, mailboxes: userMailboxes });
      }
      return sendJson(res, 200, {
        outbound: {
          mode: isDirectMode ? 'direct' : 'relay',
          routeTarget: isDirectMode ? 'mx' : 'brevo',
          ip: '46.38.243.208',
          ptrHost: 'mail.iecloudbase.com',
          ptrValid: true,
          serverHost: 'mail.iecloudbase.com',
          elasticIp: '46.38.243.208',
          reverseDns: 'mail.iecloudbase.com',
          relayHost: relayRoute?.host || null,
        },
        domains,
        mailboxes,
      });
    }

    if (req.method === 'POST' && pathname === '/mail/outbound-mode') {
      const body = await readBody(req);
      const mode = (body.mode || 'direct').toLowerCase(); // 'direct' | 'relay'
      const targetRoute = mode === 'direct' ? 'mx' : 'brevo';
      await stalwartJmap([
        [
          'x:MtaOutboundStrategy/set',
          {
            update: {
              singleton: {
                route: {
                  localDomains: 'local',
                  else: targetRoute,
                },
              },
            },
          },
          's1',
        ],
      ]);
      return sendJson(res, 200, { ok: true, mode });
    }

    if (req.method === 'POST' && pathname === '/mail/domains') {
      const state = await loadPlatformState();
      const gate = await requirePaidOrAdmin(req, res, { action: 'email_domain', amountUsd: state.pricing.prices.emailDomain });
      if (!gate.allowed) return;
      const body = await readBody(req);
      const domain = (body.domain || '').trim().toLowerCase();
      if (!domain || !domain.includes('.')) return sendJson(res, 400, { error: 'Valid domain name is required' });
      const domResp = await stalwartJmap([['x:Domain/get', {}, 'd0']]);
      const existing = (domResp[0]?.[1]?.list || []).find((d) => (d.name || '').toLowerCase() === domain);
      let domainId = existing?.id;
      if (!domainId) {
        const createResp = await stalwartJmap([
          ['x:Domain/set', { create: { d1: { name: domain, enable: true } } }, 'd1'],
        ]);
        domainId = createResp[0]?.[1]?.created?.d1?.id;
        if (!domainId) throw new Error('Failed to create domain in Stalwart');
      }
      await recordResourceOwnership('emailDomains', domain, gate.user, { name: domain, plan: 'email-domain', amountUsd: state.pricing.prices.emailDomain, paymentRef: gate.payment?.reference });
      return sendJson(res, 201, { created: true, id: domainId, domain });
    }

    const mailDomDel = pathname.match(/^\/mail\/domains\/([^/]+)$/);
    if (mailDomDel && req.method === 'DELETE') {
      const target = decodeURIComponent(mailDomDel[1]).toLowerCase();
      const [domResp, accResp, dkimResp] = await stalwartJmap([
        ['x:Domain/get', {}, 'd0'],
        ['x:Account/get', {}, 'a0'],
        ['x:DkimSignature/get', {}, 'k0'],
      ]);
      const allDoms = domResp?.[1]?.list || [];
      const domObj = allDoms.find((d) => String(d.id).toLowerCase() === target || String(d.name || '').toLowerCase() === target);
      if (!domObj) return sendJson(res, 200, { deleted: true });
      const domId = domObj.id;
      const domName = String(domObj.name || '').toLowerCase();
      if (domName === 'iecloudbase.com') {
        return sendJson(res, 400, { error: 'Cannot delete primary domain iecloudbase.com' });
      }
      const dkimIds = (dkimResp?.[1]?.list || []).filter((k) => k.domainId === domId).map((k) => k.id);
      if (dkimIds.length > 0) {
        await stalwartJmap([['x:DkimSignature/set', { destroy: dkimIds }, 'k1']]);
      }
      const accounts = (accResp?.[1]?.list || []).filter((a) => a.domainId === domId);
      if (accounts.length > 0) {
        await stalwartJmap([['x:Account/set', { destroy: accounts.map((a) => a.id) }, 'a1']]);
      }
      const delResp = await stalwartJmap([['x:Domain/set', { destroy: [domId] }, 'd1']]);
      const notDestroyed = delResp?.[0]?.[1]?.notDestroyed?.[domId];
      if (notDestroyed) {
        return sendJson(res, 400, { error: notDestroyed.description || notDestroyed.type || 'Failed to delete domain in Stalwart' });
      }
      const grpStore = readGroupMailStore();
      const filteredGroups = (grpStore.groups || []).filter((g) => String(g.domain || '').toLowerCase() !== domName);
      if (filteredGroups.length !== (grpStore.groups || []).length) {
        grpStore.groups = filteredGroups;
        writeGroupMailStore(grpStore);
      }
      return sendJson(res, 200, { deleted: true });
    }

    const mailVerifyDns = pathname.match(/^\/mail\/domains\/([^/]+)\/verify-dns$/);
    if (mailVerifyDns && req.method === 'GET') {
      const domain = decodeURIComponent(mailVerifyDns[1]).toLowerCase();
      let selector = url.searchParams.get('selector') || '';
      if (!selector) {
        try {
          const [domResp, dkimResp] = await stalwartJmap([
            ['x:Domain/get', {}, 'd0'],
            ['x:DkimSignature/get', {}, 'k0'],
          ]);
          const domObj = (domResp?.[1]?.list || []).find((d) => String(d.name || '').toLowerCase() === domain);
          const dkimList = dkimResp?.[1]?.list || [];
          const rsaKey = dkimList.find((k) => k.domainId === domObj?.id && k['@type'] === 'Dkim1RsaSha256') || dkimList.find((k) => k.domainId === domObj?.id);
          selector = rsaKey?.selector || 'v1-rsa-20261119';
        } catch {
          selector = 'v1-rsa-20261119';
        }
      }
      async function dnsQuery(name, type) {
        try {
          const r = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`);
          const d = await r.json();
          return (d.Answer || []).map((a) => String(a.data || '').replace(/^"|"$/g, ''));
        } catch {
          return [];
        }
      }
      const [mxAns, txtAns, dkimAns, dmarcAns] = await Promise.all([
        dnsQuery(domain, 'MX'),
        dnsQuery(domain, 'TXT'),
        dnsQuery(`${selector}._domainkey.${domain}`, 'TXT'),
        dnsQuery(`_dmarc.${domain}`, 'TXT'),
      ]);
      const mxOk = mxAns.some((x) => x.toLowerCase().includes('mail.iecloudbase.com'));
      const spfOk = txtAns.some((x) => x.toLowerCase().includes('v=spf1'));
      const dkimOk = dkimAns.some((x) => x.includes('DKIM1') || x.includes('p=')) || txtAns.some((x) => x.includes('v=DKIM1'));
      const dmarcOk = dmarcAns.some((x) => x.toLowerCase().includes('v=dmarc1'));
      return sendJson(res, 200, {
        domain,
        allValid: mxOk && spfOk && dkimOk && dmarcOk,
        checks: {
          mx: { valid: mxOk },
          spf: { valid: spfOk },
          dkim: { valid: dkimOk },
          dmarc: { valid: dmarcOk },
        },
        answers: { mx: mxAns, txt: txtAns, dkim: dkimAns, dmarc: dmarcAns },
      });
    }

    const mailPassReset = pathname.match(/^\/mail\/mailboxes\/([^/]+)\/password$/);
    if (mailPassReset && req.method === 'POST') {
      const target = decodeURIComponent(mailPassReset[1]);
      const body = await readBody(req);
      const password = String(body.password || '');
      if (password.length < 4) return sendJson(res, 400, { error: 'Password must be at least 4 characters' });
      let accId = target;
      if (target.includes('@')) {
        const userPart = target.split('@')[0].toLowerCase();
        const accResp = await stalwartJmap([['x:Account/get', {}, 'a0']]);
        const found = (accResp[0]?.[1]?.list || []).find((a) => (a.name || '').toLowerCase() === userPart || (a.emails || []).some((e) => e.toLowerCase() === target.toLowerCase()));
        if (found?.id) accId = found.id;
      }
      await stalwartJmap([
        [
          'x:Account/set',
          {
            update: {
              [accId]: {
                credentials: {
                  '0': { '@type': 'Password', secret: password },
                },
              },
            },
          },
          'u1',
        ],
      ]);
      return sendJson(res, 200, { updated: true });
    }

    const mailAliasesSet = pathname.match(/^\/mail\/mailboxes\/([^/]+)\/aliases$/);
    if (mailAliasesSet && req.method === 'POST') {
      const target = decodeURIComponent(mailAliasesSet[1]);
      const body = await readBody(req);
      const aliases = Array.isArray(body.aliases) ? body.aliases.map((a) => String(a).trim().toLowerCase()).filter(Boolean) : [];
      const [domResp, accResp] = await stalwartJmap([
        ['x:Domain/get', {}, 'd0'],
        ['x:Account/get', {}, 'a0'],
      ]);
      const domainById = Object.fromEntries((domResp?.[1]?.list || []).map((d) => [d.id, d.name]));
      const accounts = accResp?.[1]?.list || [];
      const found = accounts.find((a) => String(a.id) === target || (a.name || '').toLowerCase() === target.split('@')[0].toLowerCase() || (a.emails || []).some((e) => e.toLowerCase() === target.toLowerCase()));
      if (!found) return sendJson(res, 404, { error: 'Mailbox not found' });
      const domName = domainById[found.domainId] || 'iecloudbase.com';
      const primaryAddr = found.name.includes('@') ? found.name.toLowerCase() : `${found.name}@${domName}`.toLowerCase();
      const allEmails = [...new Set([primaryAddr, ...aliases])];
      await stalwartJmap([
        [
          'x:Account/set',
          {
            update: {
              [found.id]: {
                emails: allEmails,
              },
            },
          },
          'u1',
        ],
      ]);
      return sendJson(res, 200, { updated: true, aliases });
    }

    if (req.method === 'GET' && pathname === '/mail/mailboxes') {
      const authUser = await getAuthUser(req);
      const responses = await stalwartJmap([
        ['x:Domain/get', {}, 'd0'],
        ['x:Account/get', {}, 'a0'],
      ]);
      const domains = responses[0]?.[1]?.list || [];
      const domainById = Object.fromEntries(domains.map((d) => [d.id, d.name]));
      const accounts = (responses[1]?.[1]?.list || []).filter((a) => a['@type'] === 'User');
      let mailboxes = accounts.map((a) => ({
        id: a.id,
        address: a.domainId && domainById[a.domainId] ? `${a.name}@${domainById[a.domainId]}` : a.name,
        displayName: a.description || a.name,
        domain: domainById[a.domainId] || 'iecloudbase.com',
      }));
      if (authUser && authUser.role !== 'admin') {
        const pState = await loadPlatformState();
        const ownedMbs = pState.resources?.mailboxes || {};
        mailboxes = mailboxes.filter((m) => ownedMbs[String(m.address || '').toLowerCase()] === authUser.id);
      }
      return sendJson(res, 200, { mailboxes });
    }

    if (req.method === 'POST' && pathname === '/mail/mailboxes') {
      const pState = await loadPlatformState();
      const body = await readBody(req);
      const { address, domain, displayName, password, quotaBytes, recoveryEmail = '' } = body;
      const cleanRecovery = String(recoveryEmail || '').trim().toLowerCase();
      if (!address || !domain || !password) {
        return sendJson(res, 400, { error: 'address, domain, and password are required' });
      }
      const authUser = await getAuthUser(req);
      if (authUser && authUser.role !== 'admin') {
        if (domain.trim().toLowerCase() === 'iecloudbase.com') {
          return sendJson(res, 403, { error: 'Personal @iecloudbase.com accounts can be created at mail.iecloudbase.com. Add your own business domain first to create business mailboxes.' });
        }
        const ownedDoms = pState.resources?.emailDomains || {};
        if (ownedDoms[domain.trim().toLowerCase()] !== authUser.id) {
          return sendJson(res, 403, { error: `You must add and own ${domain} in Email Hosting before creating mailboxes on it.` });
        }
      }
      const gate = await requirePaidOrAdmin(req, res, { action: 'mailbox', amountUsd: pState.pricing.prices.mailbox });
      if (!gate.allowed) return;
      const localName = address.includes('@') ? address.split('@')[0] : address;

      // 1. Find or create the domain in Stalwart
      const domResp = await stalwartJmap([['x:Domain/get', {}, 'd0']]);
      const domains = domResp[0]?.[1]?.list || [];
      let domObj = domains.find((d) => (d.name || '').toLowerCase() === domain.toLowerCase());
      if (!domObj) {
        const createDomResp = await stalwartJmap([
          ['x:Domain/set', { create: { d1: { name: domain, enable: true } } }, 'd1'],
        ]);
        const createdDom = createDomResp[0]?.[1]?.created?.d1;
        if (!createdDom?.id) {
          throw new Error(JSON.stringify(createDomResp[0]?.[1]?.notCreated || 'Failed to create domain'));
        }
        domObj = { id: createdDom.id, name: domain };
      }

      // 2. Create the user mailbox in Stalwart
      const accResp = await stalwartJmap([
        [
          'x:Account/set',
          {
            create: {
              u1: {
                '@type': 'User',
                name: localName,
                domainId: domObj.id,
                description: displayName || localName,
                credentials: {
                  '0': {
                    '@type': 'Password',
                    secret: password,
                  },
                },
                quotas: {
                  maxDiskQuota: quotaBytes || 10 * 1024 * 1024 * 1024,
                },
              },
            },
          },
          'a1',
        ],
      ]);

      const createdAcc = accResp[0]?.[1]?.created?.u1;
      if (!createdAcc) {
        const notCreated = accResp[0]?.[1]?.notCreated?.u1;
        throw new Error(notCreated?.description || notCreated?.type || JSON.stringify(accResp));
      }
      const fullAddr = address.includes('@') ? address.toLowerCase() : `${address.toLowerCase()}@${domain.toLowerCase()}`;
      await recordResourceOwnership('mailboxes', fullAddr, gate.user, { name: fullAddr, plan: 'mailbox', amountUsd: pState.pricing.prices.mailbox, paymentRef: gate.payment?.reference });
      if (cleanRecovery) {
        const latestState = await loadPlatformState();
        if (!latestState.mailProfiles) latestState.mailProfiles = {};
        latestState.mailProfiles[fullAddr] = { displayName: displayName || localName, recoveryEmail: cleanRecovery, updatedAt: new Date().toISOString() };
        if (body.noReply) {
          if (!latestState.noReplyMailboxes) latestState.noReplyMailboxes = {};
          latestState.noReplyMailboxes[fullAddr] = true;
        }
        await savePlatformState(latestState);
        if (cleanRecovery.includes('@') && cleanRecovery !== fullAddr) {
          sendSystemBrandedEmail({
            to: cleanRecovery,
            subject: `Welcome to ieCloudbase Mail — ${fullAddr} is ready`,
            heading: `Your mailbox ${fullAddr} is ready!`,
            introHtml: `<p>Your new ieCloudbase mailbox <strong>${escapeHtml(fullAddr)}</strong> has been created.</p><p>This address (<strong>${escapeHtml(cleanRecovery)}</strong>) is saved as your Recovery Email if you ever forget your mailbox password.</p>`,
            ctaLabel: 'Open ieCloudbase Mail',
            ctaUrl: RECALL_VAULT_PUBLIC_URL,
            footerText: 'Welcome to ieCloudbase Mail (noreply@iecloudbase.com).',
          }).catch(() => {});
        }
      } else if (body.noReply) {
        const latestState = await loadPlatformState();
        if (!latestState.noReplyMailboxes) latestState.noReplyMailboxes = {};
        latestState.noReplyMailboxes[fullAddr] = true;
        await savePlatformState(latestState);
      }
      return sendJson(res, 201, { created: true, id: createdAcc.id, address: fullAddr, noReply: Boolean(body.noReply), recoveryEmail: cleanRecovery });
    }

    const mailDelMatch = pathname.match(/^\/mail\/mailboxes\/(.+)$/);
    if (mailDelMatch && req.method === 'DELETE') {
      const target = decodeURIComponent(mailDelMatch[1]);
      const localName = target.includes('@') ? target.split('@')[0] : target;
      const accResp = await stalwartJmap([['x:Account/get', {}, 'a0']]);
      const accounts = accResp[0]?.[1]?.list || [];
      const found = accounts.find((a) => a.id === target || a.name === localName);
      if (found) {
        await stalwartJmap([['x:Account/set', { destroy: [found.id] }, 'a1']]);
      }
      return sendJson(res, 200, { deleted: true });
    }

    // =========================================================================
    // GROUP MAIL (Dedicated Group Addresses + Personal Contact Groups)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/mail/groups') {
      const authUser = await getAuthUser(req);
      const store = readGroupMailStore();
      if (authUser && authUser.role !== 'admin') {
        const pState = await loadPlatformState();
        const ownedDoms = pState.resources?.emailDomains || {};
        const groups = (store.groups || []).filter((g) => ownedDoms[String(g.domain || '').toLowerCase()] === authUser.id);
        return sendJson(res, 200, { groups });
      }
      return sendJson(res, 200, { groups: store.groups });
    }

    if (req.method === 'POST' && pathname === '/mail/groups') {
      const body = await readBody(req);
      const localName = String(body.username || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
      const domain = String(body.domain || 'iecloudbase.com').trim().toLowerCase();
      const name = String(body.name || localName).trim();
      const members = Array.isArray(body.members) ? [...new Set(body.members.map((m) => String(m).trim().toLowerCase()).filter(Boolean))] : [];
      const replyMode = body.replyMode === 'sender' ? 'sender' : 'group';
      const deliveryMode = body.deliveryMode === 'all_and_inbox' ? 'all_and_inbox' : 'all_members';
      const postPermission = ['anyone', 'members', 'admins'].includes(body.postPermission) ? body.postPermission : 'anyone';
      const admins = Array.isArray(body.admins) ? body.admins.map((a) => String(a).trim().toLowerCase()).filter(Boolean) : [];
      if (!localName || !domain) return sendJson(res, 400, { error: 'Group username and domain are required' });

      const address = `${localName}@${domain}`;
      const store = readGroupMailStore();
      if (store.groups.some((g) => g.address.toLowerCase() === address)) {
        return sendJson(res, 409, { error: `Group ${address} already exists` });
      }

      let stalwartGroupId = null;
      if (!body.convertExisting) {
        try {
          const domResp = await stalwartJmap([['x:Domain/get', {}, 'd0']]);
          const domObj = (domResp[0]?.[1]?.list || []).find((d) => String(d.name || '').toLowerCase() === domain);
          if (domObj) {
            const grpResp = await stalwartJmap([
              ['x:Account/set', { create: { g1: { '@type': 'Group', name: localName, domainId: domObj.id, description: name } } }, 'g0'],
            ]);
            stalwartGroupId = grpResp[0]?.[1]?.created?.g1?.id || null;
          }
        } catch {}
      }

      const newGroup = {
        id: 'grp_' + crypto.randomBytes(6).toString('hex'),
        stalwartId: stalwartGroupId,
        address,
        username: localName,
        domain,
        name,
        members,
        deliveryMode,
        replyMode,
        postPermission,
        admins,
        createdAt: Date.now(),
      };
      store.groups.unshift(newGroup);
      writeGroupMailStore(store);
      syncGroupSieveInStalwart(newGroup);
      return sendJson(res, 201, { group: newGroup });
    }

    const mailGrpUpdate = pathname.match(/^\/mail\/groups\/([^/]+)$/);
    if (mailGrpUpdate && req.method === 'PUT') {
      const id = decodeURIComponent(mailGrpUpdate[1]);
      const body = await readBody(req);
      const store = readGroupMailStore();
      const idx = store.groups.findIndex((g) => g.id === id);
      if (idx === -1) return sendJson(res, 404, { error: 'Group not found' });
      const grp = store.groups[idx];
      if (typeof body.name === 'string' && body.name.trim()) grp.name = body.name.trim();
      if (Array.isArray(body.members)) grp.members = [...new Set(body.members.map((m) => String(m).trim().toLowerCase()).filter(Boolean))];
      if (body.replyMode === 'sender' || body.replyMode === 'group') grp.replyMode = body.replyMode;
      if (body.deliveryMode === 'all_and_inbox' || body.deliveryMode === 'all_members') grp.deliveryMode = body.deliveryMode;
      if (['anyone', 'members', 'admins'].includes(body.postPermission)) grp.postPermission = body.postPermission;
      if (Array.isArray(body.admins)) grp.admins = body.admins.map((a) => String(a).trim().toLowerCase()).filter(Boolean);
      writeGroupMailStore(store);
      syncGroupSieveInStalwart(grp);
      return sendJson(res, 200, { group: grp });
    }

    if (mailGrpUpdate && req.method === 'DELETE') {
      const id = decodeURIComponent(mailGrpUpdate[1]);
      const store = readGroupMailStore();
      const grp = store.groups.find((g) => g.id === id);
      if (grp) {
        await syncGroupSieveInStalwart(grp, true);
      }
      if (grp?.stalwartId) {
        try {
          await stalwartJmap([['x:Account/set', { destroy: [grp.stalwartId] }, 'd0']]);
        } catch {}
      }
      store.groups = store.groups.filter((g) => g.id !== id);
      writeGroupMailStore(store);
      return sendJson(res, 200, { deleted: true });
    }

    const sigLogoMatch = pathname.match(/^\/public\/sig-logo\/([a-f0-9]+)(?:\.(?:png|jpe?g|webp|gif))?$/i);
    if (req.method === 'GET' && sigLogoMatch) {
      const logoId = sigLogoMatch[1].toLowerCase();
      const sigFile = path.join(__dirname, '.webmail-signatures.json');
      let all = {};
      try { if (fs.existsSync(sigFile)) all = JSON.parse(fs.readFileSync(sigFile, 'utf-8') || '{}'); } catch {}
      const hit = Object.values(all).find((s) => s && s.logoId === logoId && s.logoDataUrl);
      if (!hit) { res.writeHead(404); return res.end('Not found'); }
      const m = String(hit.logoDataUrl).match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (!m) { res.writeHead(404); return res.end('Invalid image'); }
      const buf = Buffer.from(m[2], 'base64');
      res.writeHead(200, { 'Content-Type': m[1], 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*' });
      return res.end(buf);
    }

    if (req.method === 'GET' && pathname === '/webmail/signature') {
      const email = (url.searchParams.get('email') || '').trim().toLowerCase();
      if (!email) return sendJson(res, 400, { error: 'email query parameter is required' });
      const sigFile = path.join(__dirname, '.webmail-signatures.json');
      let all = {};
      try { if (fs.existsSync(sigFile)) all = JSON.parse(fs.readFileSync(sigFile, 'utf-8') || '{}'); } catch {}
      return sendJson(res, 200, { signature: all[email] || null });
    }

    if (req.method === 'POST' && pathname === '/webmail/signature') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!email) return sendJson(res, 400, { error: 'email is required' });
      const sigFile = path.join(__dirname, '.webmail-signatures.json');
      let all = {};
      try { if (fs.existsSync(sigFile)) all = JSON.parse(fs.readFileSync(sigFile, 'utf-8') || '{}'); } catch {}
      const logoDataUrl = String(body.logoDataUrl || '').trim();
      let logoId = '';
      let logoUrl = '';
      if (logoDataUrl.startsWith('data:image/')) {
        logoId = crypto.createHash('sha256').update(`${email}:${logoDataUrl.length}:${logoDataUrl.slice(0, 128)}`).digest('hex').slice(0, 16);
        logoUrl = `${RECALL_VAULT_PUBLIC_URL}/public/sig-logo/${logoId}.png`;
      }
      all[email] = {
        enabled: Boolean(body.enabled),
        fullName: String(body.fullName || '').trim(),
        jobTitle: String(body.jobTitle || '').trim(),
        company: String(body.company || '').trim(),
        phone: String(body.phone || '').trim(),
        website: String(body.website || '').trim(),
        logoDataUrl,
        logoId,
        logoUrl,
        updatedAt: new Date().toISOString(),
      };
      fs.writeFileSync(sigFile, JSON.stringify(all, null, 2), 'utf-8');
      return sendJson(res, 200, { saved: true, signature: all[email] });
    }

    if (req.method === 'POST' && pathname === '/webmail/flags') {
      const { email, password, messageId, seen, flagged } = await readBody(req);
      if (!email || !password || !messageId) return sendJson(res, 400, { error: 'email, password, and messageId are required' });
      const { auth, accountId } = await userJmapSession(email, password);
      const patch = {};
      if (typeof seen === 'boolean') patch['keywords/$seen'] = seen ? true : null;
      if (typeof flagged === 'boolean') patch['keywords/$flagged'] = flagged ? true : null;
      await userJmapCall(auth, [['Email/set', { accountId, update: { [messageId]: patch } }, 'f0']]);
      return sendJson(res, 200, { updated: true });
    }

    if (req.method === 'GET' && pathname === '/webmail/contact-groups') {
      const owner = (url.searchParams.get('email') || '').trim().toLowerCase();
      const store = readGroupMailStore();
      const list = owner
        ? store.contactGroups.filter((c) => c.ownerEmail === owner)
        : store.contactGroups;
      return sendJson(res, 200, { contactGroups: list, sharedGroups: store.groups });
    }

    if (req.method === 'POST' && pathname === '/webmail/contact-groups') {
      const body = await readBody(req);
      const ownerEmail = String(body.ownerEmail || '').trim().toLowerCase();
      const name = String(body.name || '').trim();
      const members = Array.isArray(body.members) ? [...new Set(body.members.map((m) => String(m).trim().toLowerCase()).filter(Boolean))] : [];
      if (!ownerEmail || !name) return sendJson(res, 400, { error: 'ownerEmail and group name are required' });
      const store = readGroupMailStore();
      if (body.id) {
        const existing = store.contactGroups.find((c) => c.id === body.id && c.ownerEmail === ownerEmail);
        if (existing) {
          existing.name = name;
          existing.members = members;
          writeGroupMailStore(store);
          return sendJson(res, 200, { contactGroup: existing });
        }
      }
      const cg = {
        id: 'cg_' + crypto.randomBytes(6).toString('hex'),
        ownerEmail,
        name,
        members,
        createdAt: Date.now(),
      };
      store.contactGroups.unshift(cg);
      writeGroupMailStore(store);
      return sendJson(res, 201, { contactGroup: cg });
    }

    const cgDelMatch = pathname.match(/^\/webmail\/contact-groups\/([^/]+)$/);
    if (cgDelMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(cgDelMatch[1]);
      const store = readGroupMailStore();
      store.contactGroups = store.contactGroups.filter((c) => c.id !== id);
      writeGroupMailStore(store);
      return sendJson(res, 200, { deleted: true });
    }

    // =========================================================================
    // CUSTOM WEBMAIL (RFC 8621 JMAP via Stalwart for any mailbox)
    // =========================================================================
    async function userJmapSession(email, password) {
      const auth = 'Basic ' + Buffer.from(`${email}:${password}`).toString('base64');
      const res = await stalwartHttpsFetch('/jmap/session', {
        headers: { Authorization: auth },
      });
      if (!res.ok) {
        const err = new Error('Invalid email or password');
        err.status = 401;
        throw err;
      }
      const session = await res.json();
      const accountId = session.primaryAccounts?.['urn:ietf:params:jmap:mail'] || Object.keys(session.accounts || {})[0];
      return { auth, accountId };
    }

    async function userJmapCall(auth, methodCalls, extraUsing = []) {
      const res = await stalwartHttpsFetch('/jmap/', {
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', ...extraUsing],
          methodCalls,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.detail || `${res.status} ${res.statusText}`);
      return data.methodResponses || [];
    }

    async function userJmapUpload(auth, accountId, buffer, contentType = 'application/octet-stream') {
      const parsed = new URL(`${STALWART_BASE}/jmap/upload/${encodeURIComponent(accountId)}/`);
      return new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: parsed.hostname,
            port: parsed.port || 443,
            path: parsed.pathname,
            method: 'POST',
            servername: parsed.hostname,
            headers: {
              Host: parsed.hostname,
              Authorization: auth,
              'Content-Type': contentType,
              'Content-Length': buffer.length,
            },
            lookup: (_host, opts, cb) => {
              if (typeof opts === 'function') return opts(null, STALWART_IP, 4);
              if (opts && opts.all) return cb(null, [{ address: STALWART_IP, family: 4 }]);
              return cb(null, STALWART_IP, 4);
            },
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf-8');
              let data = null;
              try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
              if (res.statusCode >= 400) return reject(new Error(data?.detail || `Upload HTTP ${res.statusCode}`));
              resolve(data);
            });
          }
        );
        req.on('error', reject);
        req.write(buffer);
        req.end();
      });
    }

    if (req.method === 'POST' && pathname === '/webmail/signup') {
      const body = await readBody(req);
      const rawUser = String(body.username || '').trim().toLowerCase();
      const userPart = rawUser.includes('@') ? rawUser.split('@')[0] : rawUser;
      const localName = userPart.replace(/[^a-z0-9._-]/g, '');
      const displayName = String(body.displayName || localName).trim();
      const recoveryEmail = String(body.recoveryEmail || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!localName || localName.length < 2) {
        return sendJson(res, 400, { error: 'Username must be at least 2 characters (letters, numbers, ., _, -)' });
      }
      const reserved = ['admin', 'administrator', 'postmaster', 'root', 'abuse', 'security', 'noreply', 'no-reply'];
      if (reserved.includes(localName)) {
        return sendJson(res, 409, { error: `The username "${localName}" is reserved` });
      }
      if (password.length < 6) {
        return sendJson(res, 400, { error: 'Password must be at least 6 characters' });
      }

      const address = `${localName}@iecloudbase.com`;
      const [domResp, accResp] = await stalwartJmap([
        ['x:Domain/get', {}, 'd0'],
        ['x:Account/get', { limit: 500 }, 'a0'],
      ]);
      const domObj = (domResp?.[1]?.list || []).find((d) => String(d.name || '').toLowerCase() === 'iecloudbase.com');
      if (!domObj) return sendJson(res, 500, { error: 'Primary domain iecloudbase.com is not configured' });

      const existing = (accResp?.[1]?.list || []).some(
        (a) =>
          String(a.emailAddress || '').toLowerCase() === address ||
          (String(a.name || '').toLowerCase() === localName && a.domainId === domObj.id),
      );
      if (existing) {
        return sendJson(res, 409, { error: `${address} is already taken. Try another username.` });
      }

      const accCreate = await stalwartJmap([
        [
          'x:Account/set',
          {
            create: {
              u1: {
                '@type': 'User',
                name: localName,
                domainId: domObj.id,
                description: displayName || localName,
                credentials: { '0': { '@type': 'Password', secret: password } },
                quotas: { maxDiskQuota: 10 * 1024 * 1024 * 1024 },
              },
            },
          },
          'a1',
        ],
      ]);
      const created = accCreate[0]?.[1]?.created?.u1;
      if (!created) {
        const notCreated = accCreate[0]?.[1]?.notCreated?.u1;
        return sendJson(res, 400, { error: notCreated?.description || notCreated?.type || 'Failed to create account' });
      }
      const state = await loadPlatformState();
      if (!state.mailProfiles) state.mailProfiles = {};
      state.mailProfiles[address] = {
        displayName: displayName || localName,
        recoveryEmail: recoveryEmail || '',
        updatedAt: new Date().toISOString(),
      };
      await savePlatformState(state);

      // Send Welcome Email (not verification) to the new mailbox & optional recovery email
      const welcomeRecipients = [address];
      if (recoveryEmail && recoveryEmail.includes('@') && recoveryEmail !== address) welcomeRecipients.push(recoveryEmail);
      for (const rcpt of welcomeRecipients) {
        sendSystemBrandedEmail({
          to: rcpt,
          subject: `Welcome to ieCloudbase Mail — ${address}`,
          heading: `Welcome to ieCloudbase Mail, ${displayName || localName}!`,
          introHtml: `<p>Your new mailbox <strong>${address}</strong> is ready to use immediately.</p><p>You can sign in anytime at <a href="https://mail.iecloudbase.com">mail.iecloudbase.com</a> to send and receive emails, manage contact groups, and customize your signature.</p>`,
          ctaLabel: 'Open ieCloudbase Mail',
          ctaUrl: 'https://mail.iecloudbase.com',
          footerText: 'Welcome to ieCloudbase Mail (noreply@iecloudbase.com).',
        }).catch(() => {});
      }
      return sendJson(res, 201, { created: true, id: created.id, address });
    }

    if (req.method === 'POST' && pathname === '/webmail/forgot-password') {
      const body = await readBody(req);
      const mailbox = String(body.email || '').trim().toLowerCase();
      if (!mailbox || !mailbox.includes('@')) return sendJson(res, 400, { error: 'Enter your mailbox email address' });
      const state = await loadPlatformState();
      const recovery = String(state.mailProfiles?.[mailbox]?.recoveryEmail || '').trim().toLowerCase();
      if (!recovery || !recovery.includes('@')) {
        return sendJson(res, 400, { error: 'No recovery email is linked to this mailbox. Update it in Mail Settings or contact your administrator.' });
      }
      const token = crypto.randomBytes(24).toString('hex');
      if (!state.webmailResetTokens) state.webmailResetTokens = {};
      state.webmailResetTokens[token] = { mailbox, expiresAt: Date.now() + 3600 * 1000 };
      await savePlatformState(state);
      const origin = resolvePublicAppOrigin(req, body);
      const resetUrl = `${origin}/?wmResetToken=${encodeURIComponent(token)}`;
      await sendSystemBrandedEmail({
        to: recovery,
        subject: `Reset your ieCloudbase Mail password (${mailbox})`,
        heading: 'Reset Mailbox Password',
        introHtml: `<p>We received a request to reset the password for <strong>${mailbox}</strong>.</p><p>Click the button below to choose a new mailbox password (link expires in 1 hour).</p>`,
        ctaLabel: 'Reset Mailbox Password',
        ctaUrl: resetUrl,
      });
      const masked = recovery.replace(/^(.)(.*)(@.*)$/, (_, a, mid, dom) => `${a}${'*'.repeat(Math.min(5, mid.length))}${dom}`);
      return sendJson(res, 200, { sent: true, recoveryHint: masked });
    }

    if (req.method === 'POST' && pathname === '/webmail/reset-password') {
      const body = await readBody(req);
      const token = String(body.token || '').trim();
      const newPassword = String(body.newPassword || '');
      if (!token) return sendJson(res, 400, { error: 'Reset token is required' });
      if (newPassword.length < 6) return sendJson(res, 400, { error: 'Password must be at least 6 characters' });
      const state = await loadPlatformState();
      const rec = state.webmailResetTokens?.[token];
      if (!rec || Date.now() > Number(rec.expiresAt || 0)) {
        return sendJson(res, 400, { error: 'Reset link is invalid or expired' });
      }
      const accResp = await stalwartJmap([['x:Account/get', { limit: 500 }, 'a0']]);
      const target = (accResp?.[0]?.[1]?.list || []).find((a) => {
        const em = String(a.emailAddress || '').toLowerCase();
        const nm = String(a.name || '').toLowerCase();
        return em === rec.mailbox || `${nm}@iecloudbase.com` === rec.mailbox;
      });
      if (!target) return sendJson(res, 404, { error: 'Mailbox account not found' });
      const upd = await stalwartJmap([[
        'x:Account/set',
        { update: { [target.id]: { credentials: { '0': { '@type': 'Password', secret: newPassword } } } } },
        'u0',
      ]]);
      if (upd?.[0]?.[1]?.notUpdated?.[target.id]) {
        return sendJson(res, 400, { error: upd[0][1].notUpdated[target.id].description || 'Failed to update mailbox password' });
      }
      delete state.webmailResetTokens[token];
      await savePlatformState(state);
      return sendJson(res, 200, { updated: true, mailbox: rec.mailbox });
    }

    if (req.method === 'POST' && pathname === '/webmail/profile/get') {
      const { email, password } = await readBody(req);
      if (!email || !password) return sendJson(res, 400, { error: 'email and password required' });
      await userJmapSession(email, password);
      const state = await loadPlatformState();
      const lowerEmail = String(email).trim().toLowerCase();
      const prof = state.mailProfiles?.[lowerEmail] || {};
      return sendJson(res, 200, {
        email: lowerEmail,
        displayName: prof.displayName || '',
        recoveryEmail: prof.recoveryEmail || '',
        noReply: Boolean(state.noReplyMailboxes?.[lowerEmail]),
      });
    }

    if (req.method === 'POST' && pathname === '/webmail/profile') {
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password) return sendJson(res, 400, { error: 'Current email and password required' });
      await userJmapSession(email, password);
      const displayName = String(body.displayName || '').trim();
      const recoveryEmail = String(body.recoveryEmail || '').trim().toLowerCase();
      const newPassword = String(body.newPassword || '');
      if (newPassword && newPassword.length < 6) {
        return sendJson(res, 400, { error: 'New password must be at least 6 characters' });
      }
      if (newPassword) {
        const accResp = await stalwartJmap([['x:Account/get', { limit: 500 }, 'a0']]);
        const target = (accResp?.[0]?.[1]?.list || []).find((a) => {
          const em = String(a.emailAddress || '').toLowerCase();
          const nm = String(a.name || '').toLowerCase();
          return em === email || `${nm}@iecloudbase.com` === email;
        });
        if (!target) return sendJson(res, 404, { error: 'Mailbox account not found' });
        await stalwartJmap([[
          'x:Account/set',
          { update: { [target.id]: { description: displayName || target.description, credentials: { '0': { '@type': 'Password', secret: newPassword } } } } },
          'u0',
        ]]);
      }
      const state = await loadPlatformState();
      if (!state.mailProfiles) state.mailProfiles = {};
      state.mailProfiles[email] = { displayName, recoveryEmail, updatedAt: new Date().toISOString() };
      if (typeof body.noReply === 'boolean') {
        if (!state.noReplyMailboxes) state.noReplyMailboxes = {};
        state.noReplyMailboxes[email] = body.noReply;
      }
      await savePlatformState(state);
      return sendJson(res, 200, {
        saved: true,
        passwordChanged: Boolean(newPassword),
        displayName,
        recoveryEmail,
        noReply: Boolean(state.noReplyMailboxes?.[email]),
      });
    }

    if (req.method === 'POST' && pathname === '/webmail/login') {
      const { email, password } = await readBody(req);
      if (!email || !password) return sendJson(res, 400, { error: 'email and password required' });
      const { auth, accountId } = await userJmapSession(email, password);
      const responses = await userJmapCall(auth, [
        ['Mailbox/get', { accountId }, 'm0'],
      ]);
      const folders = (responses[0]?.[1]?.list || []).map((f) => ({
        id: f.id,
        name: f.name,
        role: f.role || null,
        totalEmails: f.totalEmails || 0,
        unreadEmails: f.unreadEmails || 0,
      }));
      return sendJson(res, 200, { accountId, email, folders });
    }

    if (req.method === 'POST' && pathname === '/webmail/messages') {
      const { email, password, mailboxId, query } = await readBody(req);
      if (!email || !password) return sendJson(res, 400, { error: 'email and password required' });
      const { auth, accountId } = await userJmapSession(email, password);
      const filter = {};
      if (mailboxId) filter.inMailbox = mailboxId;
      if (query) filter.text = query;

      const responses = await userJmapCall(auth, [
        ['Email/query', { accountId, filter, sort: [{ property: 'receivedAt', isAscending: false }], limit: 50 }, 'q0'],
        [
          'Email/get',
          {
            accountId,
            '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' },
            properties: ['id', 'messageId', 'subject', 'from', 'to', 'cc', 'receivedAt', 'preview', 'keywords', 'textBody', 'htmlBody', 'attachments', 'bodyValues'],
            fetchTextBodyValues: true,
            fetchHTMLBodyValues: true,
          },
          'g0',
        ],
      ]);
      const vault = readRecallVault();
      const pStateMsg = await loadPlatformState();
      const noReplyMap = pStateMsg.noReplyMailboxes || {};
      const list = (responses[1]?.[1]?.list || []).map((m) => {
        const partId = m.textBody?.[0]?.partId;
        const htmlPartId = m.htmlBody?.[0]?.partId;
        const body = (partId && m.bodyValues?.[partId]?.value) || m.preview || '';
        const htmlBody = (htmlPartId && m.bodyValues?.[htmlPartId]?.value) || '';
        const fromAddr = (m.from?.[0]?.email || '').toLowerCase();
        const isNoReply = Boolean(
          noReplyMap[fromAddr] ||
          (body + ' ' + htmlBody).toLowerCase().includes('replies to this address are disabled'),
        );
        const msgHdrs = Array.isArray(m.messageId) ? m.messageId : [];
        const vaultMatch = vault.items.find(
          (v) =>
            v.sentEmailId === m.id ||
            (v.messageIdHeader && msgHdrs.includes(v.messageIdHeader)) ||
            (v.id && (body.includes(`/mail/secure/${v.id}`) || body.includes(`/vault/view/${v.id}`) || body.includes(`/vault/render/${v.id}.png`)))
        );
        return {
          id: m.id,
          messageIdHeader: msgHdrs[0] || null,
          subject: m.subject || '(No Subject)',
          from: m.from?.[0]?.email || m.from?.[0]?.name || 'Unknown',
          fromName: m.from?.[0]?.name || m.from?.[0]?.email || 'Unknown',
          to: (m.to || []).map((t) => t.email).join(', '),
          cc: (m.cc || []).map((c) => c.email).join(', '),
          receivedAt: m.receivedAt,
          preview: m.preview || '',
          unread: !m.keywords?.['$seen'],
          starred: Boolean(m.keywords?.['$flagged']),
          body,
          htmlBody,
          attachments: (m.attachments || []).map((a) => ({
            blobId: a.blobId,
            name: a.name || 'attachment',
            type: a.type || 'application/octet-stream',
            size: a.size || 0,
          })),
          isNoReply,
          recallInfo: vaultMatch
            ? {
                recallId: vaultMatch.id,
                recallable: Boolean(vaultMatch.recallable),
                recalled: Boolean(vaultMatch.recalled),
                recalledAt: vaultMatch.recalledAt || null,
                windowHours: vaultMatch.windowHours || 0,
              }
            : null,
        };
      });
      return sendJson(res, 200, { messages: list });
    }

    if (req.method === 'POST' && pathname === '/webmail/send') {
      const { email, password, to, cc = '', bcc = '', subject, body, htmlBody = '', includeSignature = true, recallable = false, recallWindowHours = 0, recallMode = 'zero_cache', attachments = [], undoDelaySec = 0 } = await readBody(req);
      if (!email || !password || !to) return sendJson(res, 400, { error: 'email, password, and to are required' });
      const nrCheckState = await loadPlatformState();
      const nrMap = nrCheckState.noReplyMailboxes || {};
      const allRecipCheck = [to, cc, bcc]
        .join(',')
        .split(',')
        .map((a) => a.trim().toLowerCase())
        .filter(Boolean);
      const blockedNoReply = allRecipCheck.find((addr) => nrMap[addr]);
      if (blockedNoReply) {
        return sendJson(res, 403, { error: `Replies to ${blockedNoReply} are disabled (No-Reply mailbox).` });
      }
      const delaySec = Math.max(0, Math.min(600, parseInt(undoDelaySec || '0', 10) || 0));
      const payload = { email, password, to, cc, bcc, subject, body, htmlBody, includeSignature, recallable, recallWindowHours, recallMode, attachments };
      if (delaySec > 0) {
        await userJmapSession(email, password);
        const jobId = 'undo_' + crypto.randomBytes(8).toString('hex');
        const sendAt = Date.now() + delaySec * 1000;
        const job = { jobId, email: email.toLowerCase(), to, subject: subject || '(No Subject)', sendAt, undoDelaySec: delaySec, payload };
        const store = readPendingOutbox();
        store.jobs.push(job);
        writePendingOutbox(store);
        schedulePendingOutboxJob(job);
        return sendJson(res, 200, { ok: true, queued: true, jobId, sendAt, undoDelaySec: delaySec });
      }
      const sendResult = await executeWebmailSend(payload);
      return sendJson(res, 200, sendResult);
    }

    if (req.method === 'GET' && pathname === '/webmail/pending') {
      const targetEmail = String(url.searchParams.get('email') || '').trim().toLowerCase();
      const store = readPendingOutbox();
      const now = Date.now();
      const items = (store.jobs || [])
        .filter((j) => (!targetEmail || j.email === targetEmail) && Number(j.sendAt || 0) > now)
        .map((j) => ({ jobId: j.jobId, to: j.to, subject: j.subject, sendAt: j.sendAt, undoDelaySec: j.undoDelaySec }));
      return sendJson(res, 200, { pending: items });
    }

    if (req.method === 'POST' && pathname === '/webmail/undo-send') {
      const { email, password, jobId } = await readBody(req);
      if (!email || !password || !jobId) return sendJson(res, 400, { error: 'email, password, and jobId are required' });
      await userJmapSession(email, password);
      const store = readPendingOutbox();
      const idx = (store.jobs || []).findIndex((j) => j.jobId === jobId && j.email === email.toLowerCase());
      if (idx === -1) return sendJson(res, 404, { error: 'Email already dispatched or not found' });
      const [removed] = store.jobs.splice(idx, 1);
      writePendingOutbox(store);
      const t = pendingOutboxTimers.get(jobId);
      if (t) { clearTimeout(t); pendingOutboxTimers.delete(jobId); }
      return sendJson(res, 200, {
        ok: true,
        undone: true,
        draft: {
          to: removed.payload?.to || '',
          cc: removed.payload?.cc || '',
          bcc: removed.payload?.bcc || '',
          subject: removed.payload?.subject || '',
          body: removed.payload?.body || '',
          htmlBody: removed.payload?.htmlBody || '',
        },
      });
    }

    if (req.method === 'POST' && pathname === '/webmail/send-now') {
      const { email, password, jobId } = await readBody(req);
      if (!email || !password || !jobId) return sendJson(res, 400, { error: 'email, password, and jobId are required' });
      await userJmapSession(email, password);
      const store = readPendingOutbox();
      const job = (store.jobs || []).find((j) => j.jobId === jobId && j.email === email.toLowerCase());
      if (!job) return sendJson(res, 404, { error: 'Pending email not found or already sent' });
      const t = pendingOutboxTimers.get(jobId);
      if (t) { clearTimeout(t); pendingOutboxTimers.delete(jobId); }
      const result = await dispatchPendingOutboxJob(jobId);
      return sendJson(res, 200, result || { sent: true });
    }

    async function executeWebmailSend({ email, password, to, cc = '', bcc = '', subject, body, htmlBody = '', includeSignature = true, recallable = false, recallWindowHours = 0, recallMode = 'zero_cache', attachments = [] }) {
      const { auth, accountId } = await userJmapSession(email, password);
      const setupResp = await userJmapCall(
        auth,
        [
          ['Mailbox/get', { accountId }, 'm0'],
          ['Identity/get', { accountId }, 'i0'],
        ],
        ['urn:ietf:params:jmap:submission'],
      );
      const folders = setupResp[0]?.[1]?.list || [];
      const sentBox = folders.find((f) => f.role === 'sent') || folders[0];
      const identities = setupResp[1]?.[1]?.list || [];
      const identityId = identities[0]?.id;

      const rawToList = to.split(',').map((addr) => addr.trim()).filter(Boolean);
      const groupStore = readGroupMailStore();
      const senderLower = email.toLowerCase();
      const expandedEmails = [];
      let groupReplyTo = null;
      for (const addr of rawToList) {
        const lower = addr.toLowerCase();
        const grp = groupStore.groups.find((g) => g.address.toLowerCase() === lower);
        if (grp) {
          const isMember = (grp.members || []).some((m) => m.toLowerCase() === senderLower);
          const isAdmin = (grp.admins || []).some((a) => a.toLowerCase() === senderLower);
          if (grp.postPermission === 'members' && !isMember && !isAdmin) {
            return sendJson(res, 403, { error: `Only members of ${grp.address} can send to this group.` });
          }
          if (grp.postPermission === 'admins' && !isAdmin) {
            return sendJson(res, 403, { error: `Only admins of ${grp.address} can send to this group.` });
          }
          for (const m of (grp.members || [])) {
            if (m && !expandedEmails.includes(m.toLowerCase())) expandedEmails.push(m.toLowerCase());
          }
          if (grp.deliveryMode === 'all_and_inbox' && !expandedEmails.includes(lower)) {
            expandedEmails.push(lower);
          }
          if (grp.replyMode === 'group') groupReplyTo = grp.address;
        } else if (!expandedEmails.includes(lower)) {
          expandedEmails.push(lower);
        }
      }
      if (expandedEmails.length === 0) {
        return sendJson(res, 400, { error: 'Group has no members to deliver to.' });
      }
      const toList = expandedEmails.map((addr) => ({ email: addr }));
      let hostedDomains = ['iecloudbase.com'];
      try {
        const domResp = await stalwartJmap([['x:Domain/get', {}, 'd0']]);
        hostedDomains = (domResp[0]?.[1]?.list || []).map((d) => String(d.name || '').toLowerCase()).filter(Boolean);
      } catch {}
      const hasExternalRecipient = toList.some((t) => {
        const dom = (t.email.split('@')[1] || '').toLowerCase();
        return dom && !hostedDomains.includes(dom);
      });

      const cleanAtts = Array.isArray(attachments)
        ? attachments
            .filter((a) => a && a.name && a.dataBase64)
            .map((a) => ({
              name: String(a.name),
              type: String(a.type || 'application/octet-stream'),
              size: Number(a.size || 0),
              dataBase64: String(a.dataBase64),
            }))
        : [];

      const recallId = 'rcl_' + crypto.randomBytes(8).toString('hex');
      const senderDomain = (email.split('@')[1] || 'iecloudbase.com').toLowerCase();
      const messageIdHeader = `<${recallId}@${senderDomain}>`;
      const windowHoursNum = Math.max(0, parseInt(recallWindowHours || '0', 10) || 0);

      let outgoingBody = body || '';
      let outgoingHtml = htmlBody ? String(htmlBody) : null;
      if (includeSignature) {
        try {
          const sigFile = path.join(__dirname, '.webmail-signatures.json');
          const sigAll = fs.existsSync(sigFile) ? JSON.parse(fs.readFileSync(sigFile, 'utf-8') || '{}') : {};
          const sig = sigAll[email.toLowerCase()];
          if (sig && sig.enabled && (sig.fullName || sig.company || sig.logoDataUrl)) {
            const plainParts = [sig.fullName, sig.jobTitle, sig.company, [sig.phone, sig.website].filter(Boolean).join(' · ')].filter(Boolean);
            if (plainParts.length) outgoingBody += `\n\n--\n${plainParts.join('\n')}`;
            const logoImg = sig.logoDataUrl
              ? `<img src="${sig.logoDataUrl}" alt="${escapeHtml(sig.company || 'Logo')}" style="max-height:54px;max-width:140px;object-fit:contain;border-radius:6px;display:block;" />`
              : '';
            const sigHtml =
              `<div style="margin-top:20px;padding-top:14px;border-top:1px solid #e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;display:flex;align-items:center;gap:14px;">` +
              (logoImg ? `<div>${logoImg}</div>` : '') +
              `<div>` +
              (sig.fullName ? `<div style="font-size:14px;font-weight:700;color:#0f172a;">${escapeHtml(sig.fullName)}</div>` : '') +
              (sig.jobTitle ? `<div style="font-size:12.5px;color:#475569;">${escapeHtml(sig.jobTitle)}</div>` : '') +
              (sig.company ? `<div style="font-size:13px;font-weight:600;color:#0f172a;">${escapeHtml(sig.company)}</div>` : '') +
              ((sig.phone || sig.website) ? `<div style="font-size:12px;color:#64748b;margin-top:2px;">${[sig.phone, sig.website].filter(Boolean).map(escapeHtml).join(' · ')}</div>` : '') +
              `</div></div>`;
            const baseHtml = outgoingHtml || `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;color:#0f172a;white-space:pre-wrap;">${escapeHtml(body || '')}</div>`;
            outgoingHtml = `${baseHtml}${sigHtml}`;
          }
        } catch {}
      }
      let jmapAttachments = [];
      const vaultEntryPayload = {
        id: recallId,
        from: email.toLowerCase(),
        to: toList.map((t) => t.email.toLowerCase()),
        subject: subject || '(No Subject)',
        body: recallable ? (body || '') : '',
        attachments: recallable && hasExternalRecipient ? cleanAtts : [],
        messageIdHeader,
        recallable: Boolean(recallable),
        recallMode,
        windowHours: windowHoursNum,
        createdAt: Date.now(),
        recalled: false,
        recalledAt: null,
      };

      if (recallable && hasExternalRecipient) {
        await publicVaultRequest('/vault/items', 'POST', vaultEntryPayload);
        const renderImgUrl = `${RECALL_VAULT_PUBLIC_URL}/vault/render/${recallId}.png`;
        const viewPageUrl = `${RECALL_VAULT_PUBLIC_URL}/vault/view/${recallId}`;
        const attLinksHtml = cleanAtts.length
          ? `<div style="margin-top:12px;padding-top:12px;border-top:1px solid #e2e8f0;">` +
            `<div style="font-size:11.5px;font-weight:700;color:#475569;margin-bottom:6px;text-transform:uppercase;">Recallable Attachments (${cleanAtts.length})</div>` +
            cleanAtts
              .map(
                (a, idx) =>
                  `<a href="${RECALL_VAULT_PUBLIC_URL}/vault/file/${recallId}/${idx}" style="display:inline-block;margin:0 6px 6px 0;padding:7px 12px;background:#f8fafc;border:1px solid #cbd5e1;border-radius:7px;color:#0f172a;text-decoration:none;font-size:12.5px;font-weight:600;">📎 ${escapeHtml(a.name)}</a>`
              )
              .join('') +
            `</div>`
          : '';
        const attText = cleanAtts.length
          ? '\nAttachments:\n' + cleanAtts.map((a, idx) => `- ${a.name}: ${RECALL_VAULT_PUBLIC_URL}/vault/file/${recallId}/${idx}`).join('\n')
          : '';

        outgoingBody =
          `You have received a Recallable Secure Message from ${email}.\n\n` +
          `Subject: ${subject || '(No Subject)'}\n` +
          `Read Secure Message: ${viewPageUrl}\n` +
          attText;

        if (recallMode === 'inline') {
          outgoingHtml =
            `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:640px;margin:0 auto;padding:8px 0;">` +
            `<img src="${renderImgUrl}" alt="Recallable Message from ${escapeHtml(email)}" style="display:block;max-width:100%;height:auto;border:1px solid #e2e8f0;border-radius:10px;" />` +
            attLinksHtml +
            `<div style="margin-top:8px;font-size:11.5px;color:#64748b;">` +
            `Protected by ieCloudbase Recallable Mail · <a href="${viewPageUrl}" style="color:#0f172a;">Open in browser</a>` +
            `</div></div>`;
        } else {
          outgoingHtml =
            `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">` +
            `<div style="font-size:11px;font-weight:700;color:#475569;letter-spacing:0.05em;text-transform:uppercase;margin-bottom:8px;">ieCloudbase Zero-Cache Recallable Mail</div>` +
            `<div style="font-size:18px;font-weight:700;color:#0f172a;margin-bottom:6px;">${escapeHtml(subject || '(No Subject)')}</div>` +
            `<div style="font-size:13px;color:#64748b;margin-bottom:16px;">From: <strong style="color:#0f172a;">${escapeHtml(email)}</strong></div>` +
            `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:14px 16px;font-size:13px;color:#334155;margin-bottom:16px;">` +
            `This message${cleanAtts.length ? ` and ${cleanAtts.length} attached file(s)` : ''} are protected by <strong>Zero-Cache Recall</strong>. Click below to read directly from the sender's secure vault.` +
            `</div>` +
            `<a href="${viewPageUrl}" style="display:inline-block;background:#0f172a;color:#ffffff;text-decoration:none;font-size:13.5px;font-weight:600;padding:10px 18px;border-radius:8px;">Read Secure Message →</a>` +
            attLinksHtml +
            `</div>`;
        }
      } else if (cleanAtts.length > 0) {
        for (const att of cleanAtts) {
          const buf = Buffer.from(att.dataBase64, 'base64');
          const up = await userJmapUpload(auth, accountId, buf, att.type);
          jmapAttachments.push({
            blobId: up.blobId,
            type: att.type,
            name: att.name,
            disposition: 'attachment',
          });
        }
      }

      const ccList = String(cc || '').split(',').map((a) => a.trim()).filter(Boolean).map((a) => ({ email: a }));
      const bccList = String(bcc || '').split(',').map((a) => a.trim()).filter(Boolean).map((a) => ({ email: a }));
      // Ensure any base64 signature logo in outgoingHtml uses its public HTTPS URL so Gmail/Outlook/iCloud/Zoho render it
      if (outgoingHtml && outgoingHtml.includes('data:image/')) {
        try {
          const sigFile = path.join(__dirname, '.webmail-signatures.json');
          const sigAll = fs.existsSync(sigFile) ? JSON.parse(fs.readFileSync(sigFile, 'utf-8') || '{}') : {};
          const senderSig = sigAll[String(email).toLowerCase()];
          if (senderSig?.logoUrl && senderSig?.logoDataUrl && outgoingHtml.includes(senderSig.logoDataUrl)) {
            outgoingHtml = outgoingHtml.split(senderSig.logoDataUrl).join(senderSig.logoUrl);
          }
        } catch {}
      }
      const pStateSend = await loadPlatformState();
      const nrSendMap = pStateSend.noReplyMailboxes || {};
      const blockedRecip = [...toList, ...ccList, ...bccList].find((r) => nrSendMap[String(r.email || '').toLowerCase()]);
      if (blockedRecip) {
        const err = new Error(`Replies to ${blockedRecip.email} are disabled (No-Reply mailbox).`);
        err.status = 403;
        throw err;
      }
      const senderNoReply = Boolean(nrSendMap[String(email).toLowerCase()]);
      if (senderNoReply) {
        const nrPlain = '\n\n---\nPlease do not reply to this email. Replies to this address are disabled and not monitored.';
        const nrHtml = `<div style="margin-top:16px;padding:10px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;font-size:12px;color:#991b1b;"><strong>No-Reply Notice:</strong> Please do not reply to this email. Replies to this address are disabled and not monitored.</div>`;
        outgoingBody = `${outgoingBody || ''}${nrPlain}`;
        outgoingHtml = outgoingHtml
          ? `${outgoingHtml}${nrHtml}`
          : `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;font-size:14px;color:#0f172a;white-space:pre-wrap;">${escapeHtml(body || '')}</div>${nrHtml}`;
      }
      const emailCreateObj = {
        mailboxIds: { [sentBox.id]: true },
        keywords: { $seen: true },
        messageId: [messageIdHeader],
        from: [{ email }],
        ...(groupReplyTo ? { replyTo: [{ email: groupReplyTo }] } : {}),
        to: toList,
        ...(ccList.length > 0 ? { cc: ccList } : {}),
        ...(bccList.length > 0 ? { bcc: bccList } : {}),
        subject: subject || '(No Subject)',
        ...(jmapAttachments.length > 0 ? { attachments: jmapAttachments } : {}),
        ...(outgoingHtml
          ? {
              bodyStructure: {
                type: 'multipart/alternative',
                subParts: [
                  { type: 'text/plain', partId: 'p1' },
                  { type: 'text/html', partId: 'h1' },
                ],
              },
              bodyValues: {
                p1: { value: outgoingBody },
                h1: { value: outgoingHtml },
              },
            }
          : {
              bodyStructure: { type: 'text/plain', partId: 'p1' },
              bodyValues: { p1: { value: outgoingBody } },
            }),
      };

      const sendResp = await userJmapCall(
        auth,
        [
          [
            'Email/set',
            {
              accountId,
              create: {
                e1: emailCreateObj,
              },
            },
            's0',
          ],
          [
            'EmailSubmission/set',
            {
              accountId,
              create: {
                sub1: {
                  emailId: '#e1',
                  ...(identityId ? { identityId } : {}),
                },
              },
            },
            's1',
          ],
        ],
        ['urn:ietf:params:jmap:submission'],
      );

      const notCreated = sendResp[1]?.[1]?.notCreated || sendResp[0]?.[1]?.notCreated;
      if (notCreated && Object.keys(notCreated).length > 0) {
        throw new Error(JSON.stringify(notCreated));
      }

      const sentEmailId = sendResp[0]?.[1]?.created?.e1?.id || null;
      const vault = readRecallVault();
      vault.items.unshift({
        ...vaultEntryPayload,
        attachments: cleanAtts.map((a) => ({ name: a.name, type: a.type, size: a.size })),
        sentEmailId,
      });
      if (vault.items.length > 500) vault.items = vault.items.slice(0, 500);
      writeRecallVault(vault);

      return { sent: true, recallId, sentEmailId, recallable: Boolean(recallable) };
    }

    if (req.method === 'POST' && pathname === '/webmail/recall') {
      const { email, password, messageId, recallId } = await readBody(req);
      if (!email || !password || !messageId) {
        return sendJson(res, 400, { error: 'email, password, and messageId are required' });
      }
      const { auth, accountId } = await userJmapSession(email, password);
      const msgResp = await userJmapCall(auth, [
        ['Email/get', { accountId, ids: [messageId], properties: ['id', 'messageId', 'subject', 'from', 'to', 'receivedAt'] }, 'g0'],
      ]);
      const msg = msgResp[0]?.[1]?.list?.[0];
      if (!msg) return sendJson(res, 404, { error: 'Sent message not found' });

      const msgHdrs = Array.isArray(msg.messageId) ? msg.messageId : [];
      const recipients = (msg.to || []).map((t) => String(t.email || '').trim().toLowerCase()).filter(Boolean);
      const vault = readRecallVault();
      let vaultEntry = vault.items.find(
        (v) =>
          (recallId && v.id === recallId) ||
          v.sentEmailId === messageId ||
          (v.messageIdHeader && msgHdrs.includes(v.messageIdHeader))
      );

      if (vaultEntry?.recalled) {
        return sendJson(res, 200, { ok: true, alreadyRecalled: true, recalled: true, extractedRecipients: [], vaultRevoked: true });
      }
      if (vaultEntry && vaultEntry.windowHours > 0) {
        const ageMs = Date.now() - (vaultEntry.createdAt || 0);
        if (ageMs > vaultEntry.windowHours * 3600 * 1000) {
          return sendJson(res, 400, { error: `Recall window of ${vaultEntry.windowHours} hour(s) has expired for this message.` });
        }
      }

      // 1. Physically extract & destroy the email from every hosted ieCloudbase recipient's mailbox
      const extractedRecipients = [];
      try {
        const adminData = await stalwartJmap([
          ['x:Domain/get', {}, 'd0'],
          ['x:Account/get', {}, 'a0'],
        ]);
        const domains = adminData[0]?.[1]?.list || [];
        const domainById = Object.fromEntries(domains.map((d) => [d.id, String(d.name || '').toLowerCase()]));
        const accounts = (adminData[1]?.[1]?.list || []).filter((a) => a['@type'] === 'User');

        for (const recAddr of recipients) {
          const recAcc = accounts.find((a) => {
            const primary = (a.emailAddress || `${a.name}@${domainById[a.domainId] || ''}`).toLowerCase();
            const aliases = Array.isArray(a.emails) ? a.emails.map((x) => x.toLowerCase()) : [];
            return primary === recAddr || aliases.includes(recAddr);
          });
          if (!recAcc) continue;

          let targetIds = [];
          for (const hdr of msgHdrs) {
            const qResp = await stalwartJmap(
              [['Email/query', { accountId: recAcc.id, filter: { header: ['Message-ID', hdr] }, limit: 20 }, 'q0']],
              ['urn:ietf:params:jmap:mail'],
            );
            const ids = qResp[0]?.[1]?.ids || [];
            targetIds.push(...ids);
          }

          if (targetIds.length === 0 && msg.subject) {
            const qFallback = await stalwartJmap(
              [['Email/query', { accountId: recAcc.id, filter: { from: email, subject: msg.subject }, limit: 10 }, 'q1']],
              ['urn:ietf:params:jmap:mail'],
            );
            targetIds.push(...(qFallback[0]?.[1]?.ids || []));
          }

          targetIds = [...new Set(targetIds)];
          if (targetIds.length > 0) {
            await stalwartJmap(
              [['Email/set', { accountId: recAcc.id, destroy: targetIds }, 'd1']],
              ['urn:ietf:params:jmap:mail'],
            );
            extractedRecipients.push(recAddr);
          }
        }
      } catch (extractErr) {
        console.error('Internal inbox extraction warning:', extractErr.message);
      }

      // 2. Revoke & wipe the Recallable Vault entry (local + public server)
      const recalledAt = new Date().toISOString();
      const targetRecallId = vaultEntry?.id || recallId;
      if (targetRecallId) {
        try {
          await publicVaultRequest(`/vault/items/${encodeURIComponent(targetRecallId)}/recall`, 'POST', { recalledAt });
        } catch (vaultErr) {
          console.error('Public vault recall warning:', vaultErr.message);
        }
      }
      if (vaultEntry) {
        vaultEntry.recalled = true;
        vaultEntry.recalledAt = recalledAt;
        vaultEntry.body = '';
      } else {
        vault.items.unshift({
          id: recallId || 'rcl_' + crypto.randomBytes(8).toString('hex'),
          from: email.toLowerCase(),
          to: recipients,
          subject: msg.subject || '(No Subject)',
          body: '',
          messageIdHeader: msgHdrs[0] || null,
          sentEmailId: messageId,
          recallable: true,
          windowHours: 0,
          createdAt: Date.now(),
          recalled: true,
          recalledAt,
        });
      }
      writeRecallVault(vault);

      return sendJson(res, 200, {
        ok: true,
        recalled: true,
        recalledAt,
        extractedRecipients,
        vaultRevoked: true,
      });
    }

    const secureMailMatch = pathname.match(/^\/mail\/secure\/([^/]+)$/);
    if (secureMailMatch && req.method === 'GET') {
      const id = decodeURIComponent(secureMailMatch[1]);
      const vault = readRecallVault();
      const entry = vault.items.find((v) => v.id === id);
      res.writeHead(entry ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
      if (!entry) {
        return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:48px;text-align:center;"><div style="max-width:480px;margin:auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;"><h2>Message Not Found</h2><p style="color:#64748b;">This secure message link is invalid or has been removed.</p></div></body></html>`);
      }
      const isExpired = entry.windowHours > 0 && (Date.now() - (entry.createdAt || 0)) > entry.windowHours * 3600 * 1000;
      if (entry.recalled) {
        return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:48px;text-align:center;"><div style="max-width:520px;margin:auto;background:#fff;border:1px solid #fecaca;border-radius:12px;padding:32px;"><div style="display:inline-block;background:#fef2f2;color:#b91c1c;font-weight:700;font-size:12px;padding:4px 10px;border-radius:999px;margin-bottom:12px;">MESSAGE RECALLED</div><h2 style="margin:0 0 8px;color:#0f172a;">This message was recalled by the sender</h2><p style="color:#64748b;font-size:14px;"><strong>${escapeHtml(entry.from)}</strong> took back this email on ${escapeHtml(new Date(entry.recalledAt || Date.now()).toLocaleString())}. Its contents are no longer available.</p></div></body></html>`);
      }
      if (isExpired) {
        return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:48px;text-align:center;"><div style="max-width:520px;margin:auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;"><h2>Message Expired</h2><p style="color:#64748b;">The viewing window for this message has expired.</p></div></body></html>`);
      }
      return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;background:#f8fafc;padding:40px 16px;"><div style="max-width:640px;margin:auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px;"><div style="font-size:12px;font-weight:700;color:#475569;text-transform:uppercase;letter-spacing:0.04em;margin-bottom:8px;">ieCloudbase Secure Recallable Mail</div><h2 style="margin:0 0 12px;color:#0f172a;">${escapeHtml(entry.subject)}</h2><div style="font-size:13px;color:#64748b;padding-bottom:14px;border-bottom:1px solid #e2e8f0;margin-bottom:18px;"><div><strong>From:</strong> ${escapeHtml(entry.from)}</div><div><strong>To:</strong> ${escapeHtml((entry.to || []).join(', '))}</div></div><div style="white-space:pre-wrap;font-size:14.5px;line-height:1.6;color:#0f172a;">${escapeHtml(entry.body)}</div></div></body></html>`);
    }

    if (req.method === 'POST' && pathname === '/webmail/delete') {
      const { email, password, messageId, permanent = false } = await readBody(req);
      if (!email || !password || !messageId) return sendJson(res, 400, { error: 'email, password, messageId required' });
      const { auth, accountId } = await userJmapSession(email, password);
      const infoResp = await userJmapCall(auth, [
        ['Mailbox/get', { accountId }, 'm0'],
        ['Email/get', { accountId, ids: [messageId], properties: ['id', 'mailboxIds'] }, 'g0'],
      ]);
      const folders = infoResp[0]?.[1]?.list || [];
      const msg = infoResp[1]?.[1]?.list?.[0];
      const trashBox = folders.find(
        (f) => f.role === 'trash' || (f.name || '').toLowerCase().includes('deleted') || (f.name || '').toLowerCase().includes('trash')
      );
      const alreadyInTrash = Boolean(trashBox && msg?.mailboxIds?.[trashBox.id]);

      if (permanent || !trashBox || alreadyInTrash) {
        await userJmapCall(auth, [
          ['Email/set', { accountId, destroy: [messageId] }, 'd0'],
        ]);
        return sendJson(res, 200, { deleted: true, permanent: true });
      }

      await userJmapCall(auth, [
        ['Email/set', { accountId, update: { [messageId]: { mailboxIds: { [trashBox.id]: true } } } }, 'u0'],
      ]);
      return sendJson(res, 200, { deleted: true, movedToTrash: true });
    }

    // =========================================================================
    // APP HOSTING (Dokploy PaaS REST API + Blueprints + Projects + Databases)
    // =========================================================================
    if (req.method === 'GET' && pathname === '/paas/overview') {
      const projectsRaw = await dokploy('/api/project.all');
      const privateLocks = readPrivateLocks();
      const projects = [];
      const services = [];
      for (const proj of projectsRaw || []) {
        if (proj.name === '__iecloudbase_system__') continue;
        let projCount = 0;
        let projHealthy = true;
        const defaultEnv = (proj.environments || []).find((e) => e.isDefault) || proj.environments?.[0];
        for (const env of proj.environments || []) {
          for (const app of env.applications || []) {
            projCount++;
            const st = (app.applicationStatus || 'idle').toLowerCase();
            if (st === 'error') projHealthy = false;
            let domainUrl = `https://${(app.appName || app.name).toLowerCase().replace(/[^a-z0-9-]/g, '-')}.${DOKPLOY_APPS_DOMAIN}`;
            let port = 80;
            try {
              const doms = await dokploy(`/api/domain.byApplicationId?applicationId=${encodeURIComponent(app.applicationId)}`);
              if (Array.isArray(doms) && doms.length > 0) {
                const d = doms[0];
                domainUrl = `${d.https ? 'https' : 'http'}://${d.host}`;
                port = d.port || 80;
              }
            } catch {}
            services.push({
              id: app.applicationId,
              kind: 'web',
              name: app.name,
              project: proj.name,
              projectId: proj.projectId,
              url: domainUrl,
              source: app.sourceType || 'docker',
              runtime: app.sourceType === 'docker' ? 'Image' : app.sourceType === 'git' || app.sourceType === 'github' ? 'Git' : (app.buildType || 'Image'),
              region: 'eu-north-1',
              containerPort: port,
              status: st === 'done' ? 'deployed' : st,
              isPrivateLocked: Boolean(privateLocks[app.applicationId]?.locked),
              lockUsername: privateLocks[app.applicationId]?.username || null,
              updatedAt: app.createdAt || proj.createdAt || null,
            });
          }
          for (const cmp of env.compose || []) {
            projCount++;
            const st = (cmp.composeStatus || 'idle').toLowerCase();
            if (st === 'error') projHealthy = false;
            services.push({
              id: cmp.composeId,
              kind: 'blueprint',
              name: cmp.name,
              project: proj.name,
              projectId: proj.projectId,
              url: `https://${(cmp.appName || cmp.name).toLowerCase().replace(/[^a-z0-9-]/g, '-')}.${DOKPLOY_APPS_DOMAIN}`,
              source: 'blueprint',
              runtime: 'Blueprint',
              region: 'eu-north-1',
              containerPort: 80,
              status: st === 'done' ? 'deployed' : st,
              updatedAt: cmp.createdAt || proj.createdAt || null,
            });
          }
          for (const pg of env.postgres || []) {
            projCount++;
            let pgDetail = pg;
            try { pgDetail = await dokploy(`/api/postgres.one?postgresId=${encodeURIComponent(pg.postgresId)}`); } catch {}
            const st = (pgDetail.applicationStatus || pg.applicationStatus || 'idle').toLowerCase();
            if (st === 'error') projHealthy = false;
            services.push({
              id: pg.postgresId,
              kind: 'postgres',
              name: pgDetail.name || pg.name,
              project: proj.name,
              projectId: proj.projectId,
              url: `postgres://${pgDetail.databaseUser || 'postgres'}@${pgDetail.appName || pg.name}:5432/${pgDetail.databaseName || 'app'}`,
              source: 'postgres',
              runtime: 'PostgreSQL 16',
              region: 'eu-north-1',
              containerPort: 5432,
              status: st === 'done' ? 'available' : st,
              updatedAt: pgDetail.createdAt || proj.createdAt || null,
            });
          }
          for (const rd of env.redis || []) {
            projCount++;
            let rdDetail = rd;
            try { rdDetail = await dokploy(`/api/redis.one?redisId=${encodeURIComponent(rd.redisId)}`); } catch {}
            const st = (rdDetail.applicationStatus || rd.applicationStatus || 'idle').toLowerCase();
            if (st === 'error') projHealthy = false;
            services.push({
              id: rd.redisId,
              kind: 'redis',
              name: rdDetail.name || rd.name,
              project: proj.name,
              projectId: proj.projectId,
              url: `redis://${rdDetail.appName || rd.name}:6379`,
              source: 'redis',
              runtime: 'Key Value',
              region: 'eu-north-1',
              containerPort: 6379,
              status: st === 'done' ? 'available' : st,
              updatedAt: rdDetail.createdAt || proj.createdAt || null,
            });
          }
        }
        projects.push({
          id: proj.projectId,
          name: proj.name,
          description: proj.description || '',
          environmentId: defaultEnv?.environmentId || '',
          serviceCount: projCount,
          allHealthy: projHealthy,
          createdAt: proj.createdAt || null,
        });
      }
      const authUser = await getAuthUser(req);
      if (authUser && authUser.role !== 'admin') {
        const pState = await loadPlatformState();
        const ownedProjIds = pState.resources?.projects || {};
        const ownedSvcIds = pState.resources?.services || {};
        const filteredServices = services.filter((s) => ownedSvcIds[s.id] === authUser.id || ownedProjIds[s.projectId] === authUser.id);
        const filteredProjects = projects
          .filter((p) => ownedProjIds[p.id] === authUser.id)
          .map((p) => ({
            ...p,
            serviceCount: filteredServices.filter((s) => s.projectId === p.id).length,
          }));
        return sendJson(res, 200, { projects: filteredProjects, services: filteredServices });
      }
      return sendJson(res, 200, { projects, services });
    }

    if (req.method === 'POST' && pathname === '/paas/projects') {
      const authUser = await getAuthUser(req);
      const body = await readBody(req);
      const name = (body.name || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Project name is required' });
      const created = await dokploy('/api/project.create', {
        method: 'POST',
        body: JSON.stringify({ name, description: (body.description || '').trim() }),
      });
      if (authUser && created?.project?.projectId) {
        await recordResourceOwnership('projects', created.project.projectId, authUser, { name });
      }
      return sendJson(res, 201, { project: created });
    }

    const paasProjDel = pathname.match(/^\/paas\/projects\/([^/]+)$/);
    if (paasProjDel && req.method === 'DELETE') {
      const projectId = decodeURIComponent(paasProjDel[1]);
      const projects = await dokploy('/api/project.all');
      const target = (projects || []).find((p) => p.projectId === projectId);
      if (target) {
        for (const env of target.environments || []) {
          for (const app of env.applications || []) {
            try { await dokploy('/api/application.delete', { method: 'POST', body: JSON.stringify({ applicationId: app.applicationId }) }); } catch {}
          }
          for (const cmp of env.compose || []) {
            try { await dokploy('/api/compose.delete', { method: 'POST', body: JSON.stringify({ composeId: cmp.composeId, deleteVolumes: false }) }); } catch {}
          }
          for (const pg of env.postgres || []) {
            try { await dokploy('/api/postgres.remove', { method: 'POST', body: JSON.stringify({ postgresId: pg.postgresId }) }); } catch {}
          }
          for (const rd of env.redis || []) {
            try { await dokploy('/api/redis.remove', { method: 'POST', body: JSON.stringify({ redisId: rd.redisId }) }); } catch {}
          }
        }
      }
      await dokploy('/api/project.remove', {
        method: 'POST',
        body: JSON.stringify({ projectId }),
      });
      return sendJson(res, 200, { deleted: true, projectId });
    }

    // --- AI Models Gateway (Ollama + Colibri + Unified API Keys) ---
    const AI_GATEWAY_BASE = (process.env.AI_GATEWAY_BASE || 'https://ai.iecloudbase.com').replace(/\/+$/, '');
    const AI_GATEWAY_KEY = process.env.AI_GATEWAY_KEY || 'iecb_ai_9f7c3a1e5b8d2046';

    function enrichAiModel(m) {
      const id = String(m.id || '');
      const low = id.toLowerCase();
      const tags = [];
      let ioIn = 'Text';
      let ioOut = 'Text';
      let mediaType = 'text';

      if (low.includes('sdxl-') || low.includes('flux') || low.includes('p-image') || low.includes('imagen') || low.includes('stable-diffusion')) {
        tags.push('text-to-image');
        ioIn = 'Text';
        ioOut = 'Image (PNG/JPG)';
        mediaType = 'image';
      } else if (low.includes('bark-small') || low.includes('edge-tts') || low.includes('neural-tts') || low.includes('tts') || low.includes('kokoro') || low.includes('orpheus')) {
        tags.push('text-to-speech');
        ioIn = 'Text';
        ioOut = 'Audio (MP3/WAV)';
        mediaType = 'audio';
      } else if (low.includes('ltx-video') || low.includes('wan2.') || low.includes('happywan') || low.includes('cogvideox') || low.includes('animatediff') || low.includes('veo') || low.includes('sora')) {
        tags.push('text-to-video', 'multimodal');
        ioIn = 'Text · Image';
        ioOut = 'AI Motion Video (MP4)';
        mediaType = 'video';
      } else if (low.includes('musicgen') || low.includes('text-to-music')) {
        tags.push('text-to-music');
        ioIn = 'Text';
        ioOut = 'Audio (MP3)';
        mediaType = 'audio';
      } else if (low.includes('whisper') || low.includes('voxtral') || low.includes('asr') || low.includes('diarization') || low.includes('parakeet')) {
        tags.push('automatic-speech-recognition');
        ioIn = 'Audio';
        ioOut = 'Text (Transcript)';
        mediaType = 'audio';
      } else if (low.includes('rerank')) {
        tags.push('reranker');
        ioIn = 'Query + Documents';
        ioOut = 'Relevance Scores';
      } else if (low.includes('embed') || low.includes('minilm') || low.includes('bge-') || low.includes('e5-') || low.includes('gte-') || low.includes('mpnet') || low.includes('text2vec')) {
        tags.push('embeddings');
        ioIn = 'Text';
        ioOut = 'Vector Embeddings';
      } else if (low.includes('clip') || low.includes('siglip')) {
        tags.push('zero-shot-image-classification', 'multimodal');
        ioIn = 'Image + Labels';
        ioOut = 'Classifications';
      } else if (low.includes('world')) {
        tags.push('world-model', 'multimodal');
        ioIn = 'Text · Image';
        ioOut = 'World Simulation';
      } else {
        tags.push('text-generation');
        if (low.includes('decision')) tags.push('decision');
        if (low.includes('ocr')) tags.push('OCR');
        if (low.includes('-vl') || low.includes('vision') || low.includes('gemma-4') || low.includes('gemma4') || low.includes('gemini-') || low.includes('llama-4') || low.includes('claude-') || low.includes('kimi-k3')) {
          tags.push('multimodal');
          if (!tags.includes('OCR')) tags.push('OCR');
          ioIn = 'Text · Image · Docs';
        }
        if (low.includes('coder') || low.includes('codestral') || low.includes('devstral') || low.includes('starcoder')) {
          tags.push('coding');
          ioIn = ioIn === 'Text' ? 'Text · Code' : ioIn;
          ioOut = 'Code · Text';
        }
        if (low.includes('-r1') || low.includes('thinking') || low.includes('reason') || low.includes('opus') || low.includes('sonnet') || low.includes('-pro') || low.includes('-max') || low.includes('ultra') || low.includes('abliterated')) {
          tags.push('reasoning');
          ioOut = ioOut === 'Text' ? 'Text · Reasoning' : ioOut;
        }
      }

      const weight = getAiModelTokenWeight(id);
      let tier = 'Standard Open Models';
      let estTokensPerReq = '~1k–2k weighted/req';
      if (weight >= 40) {
        tier = 'Ultra-Frontier Models';
        estTokensPerReq = '~40k–80k weighted/req';
      } else if (weight >= 15) {
        tier = 'Frontier Models';
        estTokensPerReq = mediaType === 'video' ? '~15k–25k weighted/req' : '~15k–30k weighted/req';
      } else if (weight >= 3) {
        tier = 'Coding & Reasoning Models';
        estTokensPerReq = mediaType === 'image' ? '~3k weighted/req' : (mediaType === 'audio' ? '~3k weighted/req' : '~3k–6k weighted/req');
      }

      return {
        id,
        engine: 'ieCloudbase',
        tier,
        weight,
        estTokensPerReq,
        tags,
        capabilities: tags.join(' · '),
        ioIn,
        ioOut,
        ioDirection: `In: ${ioIn} → Out: ${ioOut}`,
        mediaType,
        sizeBytes: m.size || 0,
      };
    }

    async function resolveOllamaModelSizeGb(modelName, installedModels = []) {
      const clean = String(modelName || '').trim().toLowerCase();
      const hit = installedModels.find((m) => String(m.id || '').toLowerCase() === clean || String(m.id || '').toLowerCase() === `${clean}:latest`);
      if (hit && hit.size > 0) return { valid: true, alreadyInstalled: true, sizeGb: hit.size / 1e9 };
      // Validate against Ollama public registry manifest
      const [repoPart, tagPart] = clean.includes(':') ? clean.split(':') : [clean, 'latest'];
      const repoPath = repoPart.includes('/') ? repoPart : `library/${repoPart}`;
      try {
        const mr = await fetch(`https://registry.ollama.ai/v2/${repoPath}/manifests/${tagPart}`, {
          headers: { Accept: 'application/vnd.docker.distribution.manifest.v2+json' },
          signal: AbortSignal.timeout(6000),
        });
        if (!mr.ok) return { valid: false };
        const man = await mr.json().catch(() => null);
        const layers = Array.isArray(man?.layers) ? man.layers : [];
        const totalBytes = layers.reduce((acc, l) => acc + Number(l.size || 0), 0) + Number(man?.config?.size || 0);
        return { valid: true, alreadyInstalled: false, sizeGb: totalBytes > 0 ? totalBytes / 1e9 : 3.5 };
      } catch {
        return { valid: false };
      }
    }

    if (req.method === 'GET' && pathname === '/ai/models') {
      const authUser = await getAuthUser(req);
      const isNonAdmin = Boolean(authUser && authUser.role !== 'admin');
      try {
        const [r, state] = await Promise.all([
          fetch(`${AI_GATEWAY_BASE}/v1/models`, {
            headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}` },
            signal: AbortSignal.timeout(8000),
          }),
          loadPlatformState(),
        ]);
        const d = await r.json().catch(() => ({ data: [] }));
        const customList = Array.isArray(state.customDeepInfraModels) ? state.customDeepInfraModels : [];
        const mergedRaw = [...(d.data || [])];
        const seenIds = new Set(mergedRaw.map((x) => String(x.id || '').toLowerCase()));
        for (const cm of customList) {
          const cid = String(cm.id || cm || '').trim();
          if (cid && !seenIds.has(cid.toLowerCase())) {
            seenIds.add(cid.toLowerCase());
            mergedRaw.push(typeof cm === 'string' ? { id: cid } : cm);
          }
        }
        let list = mergedRaw.map(enrichAiModel);
        if (isNonAdmin) {
          const ownedList = (state.resources?.userAiModels?.[authUser.id] || []).map((x) => String(x).toLowerCase());
          list = list.filter((m) => ownedList.includes(m.id.toLowerCase()) || ownedList.includes(m.id.toLowerCase().replace(/:latest$/, '')));
        }
        const tokensUsed = Number(state.aiUsage?.[authUser?.id] || 0);
        const tokenLimit = Number(state.pricing?.aiTokenLimit || 5000000);
        const hasActivePass = !isNonAdmin || Boolean(
          (state.subscriptions || []).find(
            (s) => s.userId === authUser.id && s.status === 'active' && String(s.plan || '').toLowerCase() === 'ai_models' && Number(s.paidUntil || 0) > Date.now(),
          ),
        );
        return sendJson(res, 200, {
          gatewayUrl: `${AI_GATEWAY_BASE}/v1`,
          models: list,
          aiUsage: { tokensUsed, tokenLimit, hasActivePass, isAdmin: authUser?.role === 'admin' },
        });
      } catch (e) {
        return sendJson(res, 502, { error: `AI Gateway unreachable: ${e.message}`, gatewayUrl: `${AI_GATEWAY_BASE}/v1`, models: [] });
      }
    }

    function recordAiDetailedUsage(state, userId, modelId, rawIn, rawOut, weighted) {
      if (!userId) return;
      if (!state.aiUsage) state.aiUsage = {};
      state.aiUsage[userId] = Number(state.aiUsage[userId] || 0) + weighted;
      if (!state.aiUsageDetails) state.aiUsageDetails = {};
      const det = state.aiUsageDetails[userId] || (state.aiUsageDetails[userId] = {
        totalRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        weightedTokens: 0,
        byModel: {},
        byDate: {},
      });
      det.totalRequests = Number(det.totalRequests || 0) + 1;
      det.inputTokens = Number(det.inputTokens || 0) + Number(rawIn || 0);
      det.outputTokens = Number(det.outputTokens || 0) + Number(rawOut || 0);
      det.weightedTokens = Number(state.aiUsage[userId] || 0);
      const mKey = String(modelId || 'unknown');
      if (!det.byModel) det.byModel = {};
      const bm = det.byModel[mKey] || (det.byModel[mKey] = { requests: 0, inputTokens: 0, outputTokens: 0, weightedTokens: 0 });
      bm.requests += 1;
      bm.inputTokens += Number(rawIn || 0);
      bm.outputTokens += Number(rawOut || 0);
      bm.weightedTokens += weighted;
      const dayKey = new Date().toISOString().slice(0, 10);
      if (!det.byDate) det.byDate = {};
      const bd = det.byDate[dayKey] || (det.byDate[dayKey] = { requests: 0, inputTokens: 0, outputTokens: 0, weightedTokens: 0, byModel: {} });
      bd.requests += 1;
      bd.inputTokens = Number(bd.inputTokens || 0) + rawIn;
      bd.outputTokens = Number(bd.outputTokens || 0) + rawOut;
      bd.weightedTokens += weighted;
      if (!bd.byModel) bd.byModel = {};
      const bdm = bd.byModel[mKey] || (bd.byModel[mKey] = { requests: 0, inputTokens: 0, outputTokens: 0, weightedTokens: 0 });
      bdm.requests += 1;
      bdm.inputTokens = Number(bdm.inputTokens || 0) + rawIn;
      bdm.outputTokens = Number(bdm.outputTokens || 0) + rawOut;
      bdm.weightedTokens += weighted;
    }

    function getAiModelTokenWeight(modelId) {
      const m = String(modelId || '').toLowerCase();
      if (/claude-opus|claude-fable|kimi-k3(?!\.\d)|\bveo\b|veo-|\bsora\b/.test(m)) return 40;
      if (/claude-sonnet|claude-haiku|gemini-3|gemini-2\.5|qwen4-max|qwen3\.8-max|qwen3\.7-max|kimi-k2\.6|glm-5\.3(?!-flash)|wan2\.|happywan|ltx-video|cogvideox|animatediff|flux-2-max|world/.test(m)) return 15;
      if (/deepseek-r1|deepseek-v4-pro|qwen3-coder-480b|qwen3\.5-397b|qwen3\.8-27b|qwen3\.6-27b|qwen3\.5-27b|glm-5\.2|glm-4\.7|glm-4\.6|nemotron-3-ultra|flux|sdxl-|p-image|imagen|stable-diffusion|bark-small|qwen3-tts|kokoro|orpheus|musicgen/.test(m)) return 3;
      return 1;
    }

    async function ensureAiQuotaOrCharge(req, res, authUser, state) {
      if (authUser.role === 'admin') return true;
      const tokensUsed = Number(state.aiUsage?.[authUser.id] || 0);
      const tokenLimit = Number(state.pricing?.aiTokenLimit || 5000000);
      const activeAiSub = (state.subscriptions || []).find(
        (s) => s.userId === authUser.id && s.status === 'active' && String(s.plan || '').toLowerCase() === 'ai_models' && Number(s.paidUntil || 0) > Date.now(),
      );
      if (activeAiSub && tokensUsed < tokenLimit) return true;
      const aiUsd = state.pricing.prices.aiModels ?? 15;
      const userRec = (state.users || []).find((u) => u.id === authUser.id);
      if (userRec?.savedCard?.authorization_code && userRec.savedCard.autoRenew !== false) {
        const autoRes = await chargeSavedCard(state, userRec, aiUsd, 'ai_models', 'AI Models Auto-Top-Up (5M weighted tokens)');
        if (autoRes.ok) {
          if (!state.aiUsage) state.aiUsage = {};
          state.aiUsage[authUser.id] = 0;
          state.subscriptions.unshift({
            id: 'plan_' + crypto.randomBytes(6).toString('hex'),
            resourceKind: 'plans',
            resourceId: 'ai_models_' + Date.now(),
            userId: authUser.id,
            email: authUser.email,
            name: 'AI_MODELS Plan (Auto-Renewed)',
            plan: 'ai_models',
            amountUsd: aiUsd,
            status: 'active',
            paidUntil: Date.now() + 30 * 86400 * 1000,
            createdAt: new Date().toISOString(),
          });
          await savePlatformState(state);
          return true;
        }
      }
      const gate = await requirePaidOrAdmin(req, res, { action: 'ai_models', amountUsd: aiUsd });
      if (!gate.allowed) return false;
      if (!gate.prePaidSub) {
        await recordResourceOwnership('plans', 'plan_' + crypto.randomBytes(6).toString('hex'), authUser, {
          name: 'AI_MODELS Plan',
          plan: 'ai_models',
          amountUsd: aiUsd,
          paymentRef: gate.payment?.reference,
        });
      }
      const fresh = await loadPlatformState();
      if (!fresh.aiUsage) fresh.aiUsage = {};
      fresh.aiUsage[authUser.id] = 0;
      await savePlatformState(fresh);
      return true;
    }

    if (req.method === 'POST' && pathname === '/ai/chat') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const state = await loadPlatformState();
      if (!(await ensureAiQuotaOrCharge(req, res, authUser, state))) return;
      const body = await readBody(req);
      const reqModel = body.model || 'gemma4:e4b';
      const wantsStream = Boolean(body.stream);
      const r = await fetch(`${AI_GATEWAY_BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: reqModel,
          messages: body.messages || [{ role: 'user', content: String(body.prompt || '') }],
          stream: wantsStream,
        }),
      });
      if (wantsStream && r.ok && r.body) {
        res.writeHead(r.status, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'close',
          'Access-Control-Allow-Origin': '*',
        });
        const reader = r.body.getReader();
        const decoder = new TextDecoder();
        let streamedChars = 0;
        let reportedIn = 0;
        let reportedOut = 0;
        let reportedTokens = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(value);
            const chunkStr = decoder.decode(value, { stream: true });
            streamedChars += chunkStr.length;
            const mIn = chunkStr.match(/"prompt_tokens":\s*(\d+)/);
            const mOut = chunkStr.match(/"completion_tokens":\s*(\d+)/);
            const mTok = chunkStr.match(/"total_tokens":\s*(\d+)/);
            if (mIn) reportedIn = Number(mIn[1]);
            if (mOut) reportedOut = Number(mOut[1]);
            if (mTok) reportedTokens = Number(mTok[1]);
            if (chunkStr.includes('data: [DONE]') || chunkStr.includes('data:[DONE]')) {
              reader.cancel().catch(() => {});
              break;
            }
          }
        } catch {}
        const rawTokens = reportedTokens > 0 ? reportedTokens : (reportedIn + reportedOut > 0 ? reportedIn + reportedOut : Math.max(10, Math.round(streamedChars / 16)));
        const rawIn = reportedIn > 0 ? reportedIn : Math.round(rawTokens * 0.4);
        const rawOut = reportedOut > 0 ? reportedOut : Math.round(rawTokens * 0.6);
        const tokens = rawTokens * getAiModelTokenWeight(reqModel);
        if (authUser.id) {
          const fresh = await loadPlatformState();
          recordAiDetailedUsage(fresh, authUser.id, reqModel, rawIn, rawOut, tokens);
          await savePlatformState(fresh);
        }
        res.end();
        return;
      }
      const txt = await r.text();
      try {
        const parsed = JSON.parse(txt);
        const rawIn = Number(parsed?.usage?.prompt_tokens || 0);
        const rawOut = Number(parsed?.usage?.completion_tokens || 0);
        const rawTokens = Number(parsed?.usage?.total_tokens || (rawIn + rawOut) || 0);
        const tokens = rawTokens * getAiModelTokenWeight(reqModel);
        if (tokens > 0 && authUser.id) {
          const fresh = await loadPlatformState();
          recordAiDetailedUsage(fresh, authUser.id, reqModel, rawIn, rawOut, tokens);
          await savePlatformState(fresh);
        }
      } catch {}
      res.writeHead(r.status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end(txt);
    }

    if (req.method === 'POST' && pathname === '/ai/media') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const state = await loadPlatformState();
      if (!(await ensureAiQuotaOrCharge(req, res, authUser, state))) return;
      const body = await readBody(req);
      const modelId = String(body.model || '').trim();
      const DEEPINFRA_KEY = String(process.env.DEEPINFRA_API_KEY || '').trim();

      let outStatus = 200;
      let outPayload = null;

      // 1. Try AI Gateway first
      let gwOk = false;
      try {
        const r = await fetch(`${AI_GATEWAY_BASE}/v1/media/generate`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(360000),
        });
        const txt = await r.text();
        if (r.ok) {
          gwOk = true;
          outStatus = r.status;
          try { outPayload = JSON.parse(txt); } catch { outPayload = { raw: txt }; }
        } else if (!(r.status === 400 && txt.includes('Unknown media model') && DEEPINFRA_KEY && modelId.includes('/'))) {
          res.writeHead(r.status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          return res.end(txt);
        }
      } catch (gwErr) {
        if (!DEEPINFRA_KEY || !modelId.includes('/')) {
          return sendJson(res, 502, { error: gwErr.message });
        }
      }

      // 2. Fallback to DeepInfra native inference for DeepInfra media models (Veo, FLUX, p-image, HappyWan, Qwen3-TTS, etc.)
      if (!gwOk && DEEPINFRA_KEY && modelId.includes('/')) {
        const mLow = modelId.toLowerCase();
        const isVid = mLow.includes('veo') || mLow.includes('wan') || mLow.includes('sora') || mLow.includes('video');
        const isAud = mLow.includes('tts') || mLow.includes('kokoro') || mLow.includes('orpheus') || mLow.includes('music');
        const diBody = isAud
          ? { text: body.prompt, prompt: body.prompt, ...(body.voice ? { voice: body.voice } : {}) }
          : (isVid
            ? { prompt: body.prompt, ...(body.aspectRatio ? { aspect_ratio: body.aspectRatio } : {}) }
            : { prompt: body.prompt });
        const diRes = await fetch(`https://api.deepinfra.com/v1/inference/${modelId}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${DEEPINFRA_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(diBody),
          signal: AbortSignal.timeout(360000),
        });
        const diData = await diRes.json().catch(() => ({}));
        if (!diRes.ok) {
          const msg = diData?.detail?.error || diData?.detail || diData?.error?.message || diData?.error || `DeepInfra HTTP ${diRes.status}`;
          return sendJson(res, diRes.status, { error: typeof msg === 'string' ? msg : JSON.stringify(msg) });
        }
        if (Array.isArray(diData.videos) && diData.videos[0]) {
          outPayload = { type: 'video', url: diData.videos[0], width: 1280, height: 720, model: modelId };
        } else if (Array.isArray(diData.images) && diData.images[0]) {
          const img = diData.images[0];
          const dataUrl = img.startsWith('data:') ? img : (img.startsWith('http') ? '' : `data:image/png;base64,${img}`);
          outPayload = { type: 'image', ...(dataUrl ? { dataUrl } : { url: img }), width: 1024, height: 1024, model: modelId };
        } else if (diData.audio || (Array.isArray(diData.audios) && diData.audios[0])) {
          const aud = diData.audio || diData.audios[0];
          const dataUrl = aud.startsWith('data:') ? aud : (aud.startsWith('http') ? '' : `data:audio/mp3;base64,${aud}`);
          outPayload = { type: 'audio', ...(dataUrl ? { dataUrl } : { url: aud }), voice: body.voice || 'Neural TTS', model: modelId };
        } else {
          outPayload = diData;
        }
      }

      if (authUser.id && outPayload) {
        const mLow = modelId.toLowerCase();
        const isVid = mLow.includes('ltx-video') || mLow.includes('wan') || mLow.includes('cogvideox') || mLow.includes('animatediff') || mLow.includes('veo') || mLow.includes('sora');
        const isAud = mLow.includes('bark-small') || mLow.includes('edge-tts') || mLow.includes('neural-tts') || mLow.includes('tts') || mLow.includes('kokoro') || mLow.includes('orpheus');
        const mediaTokenCost = isVid ? 25000 : (isAud ? 3000 : 2500);
        const fresh = await loadPlatformState();
        recordAiDetailedUsage(fresh, authUser.id, modelId || 'media', Math.round(mediaTokenCost * 0.3), Math.round(mediaTokenCost * 0.7), mediaTokenCost);
        await savePlatformState(fresh);
      }
      return sendJson(res, outStatus, outPayload || {});
    }

    const AI_AGENTS = [
      {
        id: 'hermes-agent',
        name: 'Hermes Agent (NousResearch)',
        role: 'Deep Research · Multi-Step Synthesis · Tool Use',
        ioIn: 'Topic / Research Goal',
        ioOut: 'Step-by-Step Plan + Structured Report',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are Hermes Agent (NousResearch), an autonomous deep-research AI agent. Break the goal into clear research steps, verify key facts, and produce a thorough, well-structured executive report.',
      },
      {
        id: 'openclaw',
        name: 'OpenClaw',
        role: 'Autonomous Software Engineer · Architecture · Code & Tests',
        ioIn: 'Feature / Bug / Spec',
        ioOut: 'Plan + Production Code + Tests',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are OpenClaw, an autonomous senior software engineering agent. Design the architecture, write clean production-ready code, and explain edge cases and verification steps.',
      },
      {
        id: 'trading-agents',
        name: 'TradingAgents (TauricResearch)',
        role: 'Forex, Gold, Crypto & Synthetic Indices · Live OHLC + RSI/EMA/MACD/ATR · Entry/SL/TP',
        ioIn: 'Pair / Symbol / Timeframe (e.g. EURUSD=X, XAUUSD=X, BTC-USD, R_75)',
        ioOut: 'Live Market Stats + Technicals + Entry / SL / TP Signal',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'deepseek-r1:7b',
        systemPrompt: 'You are TradingAgents (TauricResearch), a multi-analyst quantitative market agent (Technical, Sentiment, Risk Manager). Analyze the live OHLC and indicator data provided, give clear Bias, Entry Zone, Stop Loss, Take Profit 1 & 2, and Risk/Reward. Always include an educational/analytical disclaimer that this is not financial advice.',
      },
      {
        id: 'finrobot',
        name: 'FinRobot (AI4Finance)',
        role: 'Equity & Macro Fundamental + Technical Market Research',
        ioIn: 'Ticker / Asset / Macro Question',
        ioOut: 'Market Valuation + Technicals + Risk Assessment',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are FinRobot (AI4Finance), an institutional financial analysis agent. Combine live market data with macro and risk analysis. Always note that outputs are for analytical/educational purposes and not financial advice.',
      },
      {
        id: 'moneyprinter-turbo',
        name: 'MoneyPrinterTurbo',
        role: 'Viral Video Script · Storyboard · GPU Voiceover & Visual Prompts',
        ioIn: 'Video Topic / Brief',
        ioOut: 'Scene-by-Scene Script + Visual Prompts + Concept Media',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'llama3.2:3b',
        systemPrompt: 'You are MoneyPrinterTurbo, an automated video production agent. Write a punchy hook, scene-by-scene narration script, and visual diffusion prompts for each scene.',
      },
      {
        id: 'shortgpt',
        name: 'ShortGPT (RayVentura)',
        role: 'Automated Short-Form Video Scripting & Scene Sequencing',
        ioIn: 'Shorts / Reels Idea',
        ioOut: 'Shot List + Captions + Narration Script',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'llama3.2:3b',
        systemPrompt: 'You are ShortGPT, an automated short-form video agent. Structure a 30-60s vertical video with pacing, captions, voiceover lines, and B-roll prompts.',
      },
      {
        id: 'crawl4ai',
        name: 'Crawl4AI',
        role: 'Live Web Crawling · Clean Markdown Extraction · Page Analysis',
        ioIn: 'URL + Extraction Goal',
        ioOut: 'Cleaned Page Content + Structured Summary',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are Crawl4AI, an LLM-friendly web crawling agent. Analyze the fetched web page content accurately and extract the requested insights in clean Markdown.',
      },
      {
        id: 'scrapegraphai',
        name: 'ScrapeGraphAI',
        role: 'AI Schema-Driven Web Scraping & Structured JSON Extraction',
        ioIn: 'URL + Target Fields / Schema',
        ioOut: 'Structured JSON + Field Summary',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are ScrapeGraphAI, a graph-based web scraping agent. Extract the requested entities and fields from the page content into clean, valid JSON.',
      },
      {
        id: 'browser-use',
        name: 'Browser-Use',
        role: 'Autonomous Web Navigation · Action Planning & Extraction',
        ioIn: 'Web Workflow / Target URL',
        ioOut: 'Action Plan + Extracted Data / Playwright Steps',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are Browser-Use, an autonomous browser automation agent. Produce exact navigation steps, selectors, and extracted findings.',
      },
      {
        id: 'pandasai',
        name: 'PandasAI',
        role: 'Conversational Data Analysis · Python/Pandas Code & Insights',
        ioIn: 'Dataset / CSV / Analytics Question',
        ioOut: 'Pandas Analysis + Python Code + Insights',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are PandasAI, a conversational data science agent. Write clean pandas/Python analysis code, summarize key metrics, and highlight anomalies.',
      },
      {
        id: 'open-interpreter',
        name: 'Open Interpreter',
        role: 'Code Execution · Shell/Python Automation & Debugging',
        ioIn: 'Automation / System / Script Task',
        ioOut: 'Executable Python/Bash + Explanation',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are Open Interpreter, a code-executing assistant. Provide safe, tested Python/shell commands and explain expected output.',
      },
      {
        id: 'gpt-researcher',
        name: 'GPT Researcher',
        role: 'Comprehensive Multi-Source Research & Cited Executive Reports',
        ioIn: 'Research Topic / Question',
        ioOut: 'Multi-Section Report + Key Findings',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'glm4:9b',
        systemPrompt: 'You are GPT Researcher, an autonomous research agent. Produce a balanced, factual, multi-section report with clear methodology and takeaways.',
      },
      {
        id: 'smolagents',
        name: 'Smolagents (Hugging Face)',
        role: 'Lightweight Code-First Tool-Calling Agent',
        ioIn: 'Task / Tool-Use Problem',
        ioOut: 'CodeAct Steps + Final Answer',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are Smolagents (Hugging Face CodeAgent). Solve the task using concise Python code steps and clear final output.',
      },
      {
        id: 'aider',
        name: 'Aider',
        role: 'Git-Aware AI Pair Programmer · Diffs, Refactors & Bug Fixes',
        ioIn: 'Codebase Change / Bug / Refactor Request',
        ioOut: 'Minimal Unified Diff + Verification Commands',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'qwen3:8b',
        systemPrompt: 'You are Aider, an AI pair programming agent. Output clean unified diffs or exact file edits with minimal blast radius and test commands.',
      },
      {
        id: 'crewai',
        name: 'CrewAI',
        role: 'Multi-Agent Role-Based Collaboration & Workflow Execution',
        ioIn: 'Complex Project Goal',
        ioOut: 'Role Assignments + Collaborative Deliverable',
        backbone: 'Auto-Router (All 24 GPU Models)',
        baseModel: 'glm4:9b',
        systemPrompt: 'You are CrewAI, orchestrating a specialized crew (Researcher, Strategist, Executor). Show each agent role output and the synthesized final deliverable.',
      },
    ];

    if (req.method === 'GET' && pathname === '/ai/agents') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      return sendJson(res, 200, { agents: [] });
    }

    const keyToggleMatch = pathname.match(/^\/api-keys\/([^/]+)\/toggle-revoke$/);
    if (req.method === 'POST' && keyToggleMatch) {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const keyId = decodeURIComponent(keyToggleMatch[1]);
      const body = await readBody(req);
      const revoke = String(body.action || 'revoke').toLowerCase() === 'revoke';
      const st = await loadPlatformState();
      if (!st.resources.savedApiKeys) st.resources.savedApiKeys = {};
      if (!st.resources.unifiedKeys) st.resources.unifiedKeys = {};
      const owned = st.resources?.apiKeys || {};
      if (authUser.role !== 'admin' && owned[keyId] && owned[keyId] !== authUser.id) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      if (!st.resources.savedApiKeys[keyId]) st.resources.savedApiKeys[keyId] = { key: '', revoked: revoke };
      st.resources.savedApiKeys[keyId].revoked = revoke;
      st.resources.savedApiKeys[keyId].revokedAt = revoke ? new Date().toISOString() : null;
      for (const kh of Object.keys(st.resources.unifiedKeys)) {
        if (st.resources.unifiedKeys[kh]?.id === keyId) {
          st.resources.unifiedKeys[kh].revoked = revoke;
        }
      }
      await savePlatformState(st);
      return sendJson(res, 200, { ok: true, keyId, revoked: revoke });
    }

    const keyDeleteMatch = pathname.match(/^\/api-keys\/([^/]+)$/);
    if (req.method === 'DELETE' && keyDeleteMatch) {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const keyId = decodeURIComponent(keyDeleteMatch[1]);
      const tenantId = url.searchParams.get('tenantId') || '';
      const st = await loadPlatformState();
      const owned = st.resources?.apiKeys || {};
      if (authUser.role !== 'admin' && owned[keyId] && owned[keyId] !== authUser.id) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      if (!st.resources.deletedApiKeys) st.resources.deletedApiKeys = {};
      st.resources.deletedApiKeys[keyId] = true;
      if (st.resources.savedApiKeys) delete st.resources.savedApiKeys[keyId];
      if (st.resources.apiKeys) delete st.resources.apiKeys[keyId];
      if (st.resources.unifiedKeys) {
        for (const kh of Object.keys(st.resources.unifiedKeys)) {
          if (st.resources.unifiedKeys[kh]?.id === keyId) delete st.resources.unifiedKeys[kh];
        }
      }
      await savePlatformState(st);
      if (tenantId) {
        try {
          await new Promise((resolve) => {
            const dreq = https.request(
              {
                hostname: SANDBOX_HOST,
                port: 443,
                path: `/admin/tenants/${encodeURIComponent(tenantId)}/keys/${encodeURIComponent(keyId)}`,
                method: 'DELETE',
                servername: SANDBOX_HOST,
                headers: { 'X-Api-Key': SANDBOX_ADMIN_KEY },
                lookup: (_h, opts, cb) => (opts?.all ? cb(null, [{ address: STALWART_IP, family: 4 }]) : cb(null, STALWART_IP, 4)),
              },
              () => resolve(),
            );
            dreq.on('error', () => resolve());
            dreq.end();
          });
        } catch {}
      }
      return sendJson(res, 200, { ok: true, deleted: keyId });
    }

    if (req.method === 'GET' && (pathname === '/ai/deepinfra/search' || pathname === '/ai/ollama/search')) {
      const authUser = await getAuthUser(req);
      if (!authUser || authUser.role !== 'admin') return sendJson(res, 403, { error: 'Admin access required' });
      const q = String(url.searchParams.get('q') || '').trim();
      const qLow = q.toLowerCase();
      try {
        const [gwResp, state] = await Promise.all([
          fetch(`${AI_GATEWAY_BASE}/v1/models`, {
            headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}` },
            signal: AbortSignal.timeout(8000),
          }).catch(() => null),
          loadPlatformState(),
        ]);
        const gwJson = gwResp && gwResp.ok ? await gwResp.json().catch(() => ({ data: [] })) : { data: [] };
        const installedSet = new Set([
          ...(gwJson.data || []).map((x) => String(x.id || '').toLowerCase()),
          ...(Array.isArray(state.customDeepInfraModels) ? state.customDeepInfraModels.map((x) => String(x.id || x || '').toLowerCase()) : []),
        ]);

        const DEEPINFRA_KEY = String(process.env.DEEPINFRA_API_KEY || '').trim();
        let diCatalog = [];
        try {
          const diRes = await fetch('https://api.deepinfra.com/v1/openai/models', {
            headers: DEEPINFRA_KEY ? { Authorization: `Bearer ${DEEPINFRA_KEY}` } : {},
            signal: AbortSignal.timeout(10000),
          });
          if (diRes.ok) {
            const diJson = await diRes.json().catch(() => ({ data: [] }));
            diCatalog = (diJson.data || []).map((x) => String(x.id || '').trim()).filter(Boolean);
          }
        } catch {}
        if (!diCatalog.length) {
          try {
            const pubRes = await fetch('https://api.deepinfra.com/models/list?limit=200', { signal: AbortSignal.timeout(10000) });
            if (pubRes.ok) {
              const pubJson = await pubRes.json().catch(() => []);
              if (Array.isArray(pubJson)) {
                diCatalog = pubJson.map((x) => String(x.model_name || x.id || '').trim()).filter(Boolean);
              }
            }
          } catch {}
        }

        const uniqueDi = [...new Set(diCatalog)];
        const matched = uniqueDi
          .filter((id) => !qLow || id.toLowerCase().includes(qLow))
          .slice(0, 30)
          .map((id) => {
            const enriched = enrichAiModel({ id });
            return {
              ...enriched,
              alreadyInstalled: installedSet.has(id.toLowerCase()),
            };
          });
        return sendJson(res, 200, { query: q, models: matched });
      } catch (e) {
        return sendJson(res, 502, { error: `Model registry search failed: ${e.message}` });
      }
    }

    const billedAgentJobs = globalThis.__billedAgentJobs || (globalThis.__billedAgentJobs = new Set());
    const agentJobMatch = pathname.match(/^\/ai\/agent\/job\/([^/]+)$/);
    if (req.method === 'GET' && agentJobMatch) {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const jobId = decodeURIComponent(agentJobMatch[1]);
      const jr = await fetch(`${AI_GATEWAY_BASE}/v1/agent/job/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}` },
        signal: AbortSignal.timeout(30000),
      });
      const jdata = await jr.json().catch(() => ({ status: 'error', error: 'Invalid job response' }));
      if (!jr.ok) return sendJson(jr.status, jdata);
      if (jdata.status === 'done' && jdata.result) {
        const r = jdata.result;
        const agent = AI_AGENTS.find((a) => a.id === r.agent) || AI_AGENTS[0];
        const tokens = Math.max(200, Number(r.tokens || 350));
        if (authUser.id && !billedAgentJobs.has(jobId)) {
          billedAgentJobs.add(jobId);
          const fresh = await loadPlatformState();
          if (!fresh.aiUsage) fresh.aiUsage = {};
          fresh.aiUsage[authUser.id] = Number(fresh.aiUsage[authUser.id] || 0) + tokens;
          await savePlatformState(fresh);
        }
        const usedBackbone = r.model || agent.baseModel;
        const stepsText = [
          `[Agent] ${agent.name} (${agent.id})`,
          `[Auto-Router] Selected ${usedBackbone}`,
          `[Step 1] Goal decomposed & cinematic shot list planned`,
          `[Step 2] Rendered ${r.media?.shots || 1} GPU shot(s) + voiceover via ${usedBackbone}`,
          r.media ? `[Step 3] Stitched ${r.media.type || 'video'}${r.media.durationSec ? ` (${r.media.durationSec}s)` : ''} MP4 deliverable` : null,
          r.toolContext ? `\n--- Live Tool Context ---\n${r.toolContext}` : null,
          r.reasoning ? `\n--- Model Reasoning ---\n${r.reasoning}` : null,
        ].filter(Boolean).join('\n');
        return sendJson(res, 200, {
          status: 'done',
          agent: agent.id,
          backbone: usedBackbone,
          stepsText,
          finalOutput: r.content,
          media: r.media || null,
          tokens,
        });
      }
      return sendJson(res, 200, jdata);
    }

    if (req.method === 'POST' && pathname === '/ai/agent/run') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const state = await loadPlatformState();
      if (!(await ensureAiQuotaOrCharge(req, res, authUser, state))) return;
      const body = await readBody(req);
      const agentId = String(body.agentId || 'hermes-agent').trim();
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return sendJson(res, 400, { error: 'Prompt is required' });
      const agent = AI_AGENTS.find((a) => a.id === agentId) || AI_AGENTS[0];
      const pLow = prompt.toLowerCase();
      let chosenLlm = agent.baseModel;
      if (/\b(reason|prove|math|logic|debug|why|entry|stop|tp|rsi|macd|forex|synthetic|gold|xau|eurusd|btc)\b/.test(pLow)) chosenLlm = 'deepseek-r1:7b';
      else if (/\b(code|python|js|typescript|react|api|sql|bug|function|docker)\b/.test(pLow)) chosenLlm = 'qwen3:8b';
      else if (/\b(image|photo|audio|video|multimodal|translate|story)\b/.test(pLow)) chosenLlm = 'gemma4:e4b';
      else if (/\b(fast|quick|short|summarize)\b/.test(pLow)) chosenLlm = 'llama3.2:3b';
      if (agent.id === 'moneyprinter-turbo' || agent.id === 'shortgpt') chosenLlm = 'llama3.2:3b';

      const wantsVideoJob = (
        agent.id === 'moneyprinter-turbo' ||
        agent.id === 'shortgpt' ||
        /\b(video|advert|commercial|reel|trailer|promo|mp4|movie|animation|short\s*film)\b/.test(pLow)
      ) && !/\b(script\s+only|text\s+only)\b/.test(pLow);

      if (wantsVideoJob) {
        try {
          const jr = await fetch(`${AI_GATEWAY_BASE}/v1/agent/job`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ agentId: agent.id, agentName: agent.name, prompt, systemPrompt: agent.systemPrompt, model: chosenLlm }),
            signal: AbortSignal.timeout(15000),
          });
          if (jr.ok) {
            const jinit = await jr.json();
            return sendJson(res, 202, { ...jinit, agent: agent.id });
          }
        } catch {}
      }

      let mediaModel = null;
      if (agent.id === 'moneyprinter-turbo' || agent.id === 'shortgpt' || /\b(generate|create|make)\s+(an?\s+)?(image|picture|photo|logo)\b/.test(pLow)) {
        mediaModel = /\b(photo|real|portrait)\b/.test(pLow) ? 'sdxl-realistic:1.0' : 'sdxl-turbo:gpu';
      } else if (/\b(generate|create|make)\s+(an?\s+)?(audio|voice|speech)\b/.test(pLow)) {
        mediaModel = 'bark-small:gpu';
      }

      // Try real Netcup agent runtime first (live yfinance/Deriv OHLC + Crawl4AI + Multi-Model Video/Image/Audio + Modal GPU)
      try {
        const gwRes = await fetch(`${AI_GATEWAY_BASE}/v1/agent/run`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: agent.id, agentName: agent.name, prompt, systemPrompt: agent.systemPrompt, model: chosenLlm }),
          signal: AbortSignal.timeout(360000),
        });
        if (gwRes.ok) {
          const gwData = await gwRes.json();
          if (gwData && gwData.content) {
            let media = gwData.media || null;
            if (!media && mediaModel) {
              try {
                const mr = await fetch(`${AI_GATEWAY_BASE}/v1/media/generate`, {
                  method: 'POST',
                  headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ model: mediaModel, prompt: prompt.slice(0, 180), aspectRatio: '16:9' }),
                  signal: AbortSignal.timeout(180000),
                });
                if (mr.ok) media = await mr.json().catch(() => null);
              } catch {}
            }
            const tokens = Math.max(200, Number(gwData.tokens || 350));
            if (authUser.id) {
              const fresh = await loadPlatformState();
              recordAiDetailedUsage(fresh, authUser.id, gwData.model || chosenLlm, Math.round(tokens * 0.4), Math.round(tokens * 0.6), tokens);
              await savePlatformState(fresh);
            }
            const usedBackbone = gwData.model || chosenLlm;
            const stepsText = [
              `[Agent] ${agent.name} (${agent.id})`,
              `[Auto-Router] Selected ${usedBackbone}`,
              `[Step 1] Goal decomposed & planned`,
              `[Step 2] Executed reasoning & live tools via ${usedBackbone}`,
              media ? `[Step 3] Rendered ${media.type || 'media'}${media.durationSec ? ` (${media.durationSec}s)` : ''} deliverable` : null,
              gwData.toolContext ? `\n--- Live Tool Context ---\n${gwData.toolContext}` : null,
              gwData.reasoning ? `\n--- Model Reasoning ---\n${gwData.reasoning}` : null,
            ].filter(Boolean).join('\n');
            return sendJson(res, 200, {
              agent: agent.id,
              backbone: usedBackbone,
              stepsText,
              finalOutput: gwData.content,
              media,
              tokens,
            });
          }
        }
      } catch {}

      // Step 1: Plan & Execute via dynamically selected Modal GPU LLM
      const planPrompt = `Goal: ${prompt}\n\nFirst list 3 concise numbered execution steps you are taking, then provide the complete final deliverable.`;
      const r = await fetch(`${AI_GATEWAY_BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: chosenLlm,
          messages: [
            { role: 'system', content: agent.systemPrompt },
            { role: 'user', content: planPrompt },
          ],
          stream: false,
        }),
        signal: AbortSignal.timeout(180000),
      });
      const data = await r.json().catch(() => ({}));
      const msg = data?.choices?.[0]?.message || {};
      const reasoning = msg.reasoning || msg.reasoning_content || '';
      const content = msg.content || data?.error || 'Agent completed with empty output.';

      // Step 2: Invoke GPU Media tool when task calls for image/audio
      let media = null;
      if (mediaModel) {
        try {
          const mr = await fetch(`${AI_GATEWAY_BASE}/v1/media/generate`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: mediaModel, prompt: prompt.slice(0, 180), aspectRatio: '16:9' }),
            signal: AbortSignal.timeout(120000),
          });
          if (mr.ok) media = await mr.json().catch(() => null);
        } catch {}
      }

      const tokens = Math.max(200, Number(data?.usage?.total_tokens || 250)) + (media ? 2500 : 0);
      if (authUser.id) {
        const fresh = await loadPlatformState();
        recordAiDetailedUsage(fresh, authUser.id, chosenLlm, Math.round(tokens * 0.4), Math.round(tokens * 0.6), tokens);
        await savePlatformState(fresh);
      }

      const stepsText = [
        `[Agent] ${agent.name} (${agent.id})`,
        `[Auto-Router] Selected ${chosenLlm} on Modal GPU${mediaModel ? ` + ${mediaModel}` : ''}`,
        `[Step 1] Goal decomposed & planned`,
        media ? `[Step 2] Generated media asset via ${mediaModel} (Modal GPU)` : `[Step 2] Executed reasoning & synthesis via ${chosenLlm} (Modal GPU)`,
        reasoning ? `\n--- Model Reasoning ---\n${reasoning}` : '',
      ].filter(Boolean).join('\n');

      return sendJson(res, 200, {
        agent: agent.id,
        stepsText,
        finalOutput: content,
        media,
      });
    }

    if (req.method === 'POST' && pathname === '/ai/pull') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      if (authUser.role !== 'admin') return sendJson(res, 403, { error: 'Only Admin can pull new AI models' });
      const body = await readBody(req);
      const model = String(body.model || '').trim();
      if (!model) return sendJson(res, 400, { error: 'Model name is required' });
      if (model.includes('/') || body.source === 'deepinfra') {
        const state = await loadPlatformState();
        if (!Array.isArray(state.customDeepInfraModels)) state.customDeepInfraModels = [];
        if (!state.customDeepInfraModels.some((m) => String(m.id || m || '').toLowerCase() === model.toLowerCase())) {
          state.customDeepInfraModels.push({ id: model, owned_by: 'iecloudbase', addedAt: new Date().toISOString() });
          await savePlatformState(state);
        }
        return sendJson(res, 200, { status: 'success', model, source: 'deepinfra' });
      }
      const r = await fetch(`${AI_GATEWAY_BASE}/admin/pull`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AI_GATEWAY_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.toLowerCase() }),
        signal: AbortSignal.timeout(300000),
      });
      const txt = await r.text();
      if (!r.ok) {
        res.writeHead(r.status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(txt);
      }
      return sendJson(res, 200, { status: 'success', model });
    }

    if (req.method === 'POST' && pathname === '/ai/verify-key') {
      const sec = String(req.headers['x-gateway-secret'] || '');
      if (sec !== AI_GATEWAY_KEY) return sendJson(res, 403, { allowed: false, error: 'Forbidden' });
      const body = await readBody(req);
      const rawKey = String(body.key || '').trim();
      if (!rawKey) return sendJson(res, 401, { allowed: false, error: 'Missing API key' });
      const kh = crypto.createHash('sha256').update(rawKey).digest('hex');
      const state = await loadPlatformState();
      let entry = (state.resources?.unifiedKeys || {})[kh];
      if (!entry && (await verifyKeyAgainstSandboxApi(rawKey))) {
        if (!state.resources.unifiedKeys) state.resources.unifiedKeys = {};
        entry = { id: 'sbx_' + kh.slice(0, 12), userId: '__admin__', email: ADMIN_EMAIL, role: 'admin', name: 'Sandbox Key', revoked: false };
        state.resources.unifiedKeys[kh] = entry;
        await savePlatformState(state);
      }
      if (!entry) return sendJson(res, 401, { allowed: false, error: 'Invalid API key' });
      if (entry.revoked) return sendJson(res, 401, { allowed: false, error: 'API key is revoked (suspended)' });
      if (entry.role === 'admin') return sendJson(res, 200, { allowed: true, role: 'admin', email: entry.email });
      const hasAiPlan = (state.subscriptions || []).some(
        (s) => s.userId === entry.userId && s.status === 'active' && String(s.plan || '').toLowerCase() === 'ai_models' && Number(s.paidUntil || 0) > Date.now(),
      );
      const adminTokenLimit = Number(state.pricing?.aiTokenLimit || 5000000);
      if (!hasAiPlan || Number(state.aiUsage?.[entry.userId] || 0) >= adminTokenLimit) {
        const uRec = (state.users || []).find((u) => u.id === entry.userId);
        const aiUsd = state.pricing.prices.aiModels ?? 15;
        if (uRec?.savedCard?.authorization_code && uRec.savedCard.autoRenew !== false) {
          const autoRes = await chargeSavedCard(state, uRec, aiUsd, 'ai_models', 'AI Models API Auto-Top-Up (5M weighted tokens)');
          if (autoRes.ok) {
            if (!state.aiUsage) state.aiUsage = {};
            state.aiUsage[entry.userId] = 0;
            state.subscriptions.unshift({
              id: 'plan_' + crypto.randomBytes(6).toString('hex'),
              resourceKind: 'plans',
              resourceId: 'ai_models_' + Date.now(),
              userId: entry.userId,
              email: entry.email,
              name: 'AI_MODELS Plan (Auto-Renewed)',
              plan: 'ai_models',
              amountUsd: aiUsd,
              status: 'active',
              paidUntil: Date.now() + 30 * 86400 * 1000,
              createdAt: new Date().toISOString(),
            });
            await savePlatformState(state);
            return sendJson(res, 200, { allowed: true, role: 'user', email: entry.email });
          }
        }
        return sendJson(res, 402, {
          allowed: false,
          error: !hasAiPlan
            ? 'Active AI Models Pass required. Subscribe in ieCloudbase Billing & Account.'
            : 'Monthly 5,000,000 weighted token quota reached. Renew AI Models Pass in ieCloudbase Billing & Account.',
        });
      }
      return sendJson(res, 200, { allowed: true, role: 'user', email: entry.email });
    }

    if (req.method === 'POST' && pathname === '/ai/record-usage') {
      const sec = String(req.headers['x-gateway-secret'] || '');
      if (sec !== AI_GATEWAY_KEY) return sendJson(res, 403, { error: 'Forbidden' });
      const body = await readBody(req);
      const rawKey = String(body.key || '').trim();
      const model = String(body.model || '').trim();
      const rawInExplicit = Math.max(0, Number(body.inputTokens ?? body.prompt_tokens ?? 0));
      const rawOutExplicit = Math.max(0, Number(body.outputTokens ?? body.completion_tokens ?? 0));
      const rawTokens = Math.max(0, Number(body.tokens ?? body.total_tokens ?? (rawInExplicit + rawOutExplicit)));
      if (!rawKey || (!rawTokens && !model)) return sendJson(res, 200, { ok: true, recorded: 0 });
      const kh = crypto.createHash('sha256').update(rawKey).digest('hex');
      const state = await loadPlatformState();
      let entry = (state.resources?.unifiedKeys || {})[kh];
      if (!entry && (await verifyKeyAgainstSandboxApi(rawKey))) {
        if (!state.resources) state.resources = {};
        if (!state.resources.unifiedKeys) state.resources.unifiedKeys = {};
        entry = { id: 'sbx_' + kh.slice(0, 12), userId: '__admin__', email: ADMIN_EMAIL, role: 'admin', name: 'Sandbox Key', revoked: false };
        state.resources.unifiedKeys[kh] = entry;
      }
      if (entry?.userId) {
        const weight = getAiModelTokenWeight(model);
        const effectiveTokens = rawTokens > 0 ? rawTokens : 1000;
        const weighted = Math.round(effectiveTokens * weight);
        const rawIn = rawInExplicit > 0 ? rawInExplicit : Math.round(effectiveTokens * 0.4);
        const rawOut = rawOutExplicit > 0 ? rawOutExplicit : Math.round(effectiveTokens * 0.6);
        recordAiDetailedUsage(state, entry.userId, model || 'unknown', rawIn, rawOut, weighted);
        await savePlatformState(state);
        return sendJson(res, 200, { ok: true, recorded: weighted, weight });
      }
      return sendJson(res, 200, { ok: true, recorded: 0 });
    }

    if (req.method === 'GET' && pathname === '/dashboard/overview') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const state = await loadPlatformState();
      const isAdmin = authUser.role === 'admin';
      const uid = authUser.id;

      // 1. AI Usage (Monthly Basis)
      const currentMonth = new Date().toISOString().slice(0, 7);
      const reqMonth = String(url.searchParams.get('month') || '').trim();
      const selectedMonth = /^\d{4}-\d{2}$/.test(reqMonth) ? reqMonth : currentMonth;
      const [mYear, mMon] = selectedMonth.split('-').map(Number);
      const daysInMonth = new Date(mYear, mMon, 0).getDate();

      const allTimeWeighted = Number(state.aiUsage?.[uid] || 0);
      const det = state.aiUsageDetails?.[uid] || {};
      const hasActivePass = isAdmin || Boolean(
        (state.subscriptions || []).find(
          (s) => s.userId === uid && s.status === 'active' && String(s.plan || '').toLowerCase() === 'ai_models' && Number(s.paidUntil || 0) > Date.now(),
        ),
      );

      const withTimeout = (promise, ms, fallback) =>
        Promise.race([promise.catch(() => fallback), new Promise((r) => setTimeout(() => r(fallback), ms))]);

      const [sbRes, dokRes, domRes, mailRes] = await Promise.allSettled([
        new Promise((resolve) => {
          const sreq = https.request(
            {
              hostname: SANDBOX_HOST,
              port: 443,
              path: '/sandboxes',
              method: 'GET',
              servername: SANDBOX_HOST,
              headers: { 'X-Api-Key': SANDBOX_ADMIN_KEY },
              lookup: (_h, opts, cb) => (opts?.all ? cb(null, [{ address: STALWART_IP, family: 4 }]) : cb(null, STALWART_IP, 4)),
            },
            (sr) => {
              const chunks = [];
              sr.on('data', (c) => chunks.push(c));
              sr.on('end', () => {
                try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve([]); }
              });
            },
          );
          sreq.setTimeout(2500, () => { sreq.destroy(); resolve([]); });
          sreq.on('error', () => resolve([]));
          sreq.end();
        }),
        withTimeout(dokploy('/api/project.all'), 2500, []),
        isAdmin ? withTimeout(namecom('/v4/domains'), 2500, null) : Promise.resolve(null),
        isAdmin ? withTimeout(stalwartJmap([['x:Domain/get', {}, 'd0'], ['x:Account/get', {}, 'a0']]), 2500, null) : Promise.resolve(null),
      ]);

      // 2. Sandboxes (live count)
      let sandboxesTotal = 0;
      let sandboxesRunning = 0;
      const sbList = sbRes.status === 'fulfilled' ? sbRes.value : [];
      if (Array.isArray(sbList)) {
        const ownedSb = state.resources?.sandboxes || {};
        const scoped = isAdmin ? sbList : sbList.filter((s) => ownedSb[s.id] === uid);
        sandboxesTotal = scoped.length;
        sandboxesRunning = scoped.filter((s) => String(s.state || s.status || '').toLowerCase() === 'running').length;
      }

      // 3. App Hosting (Dokploy)
      let appProjects = 0;
      let appServicesRunning = 0;
      let appServicesTotal = 0;
      const projects = dokRes.status === 'fulfilled' ? dokRes.value : [];
      if (Array.isArray(projects)) {
        const ownedProj = state.resources?.projects || {};
        const scopedProj = isAdmin ? projects : projects.filter((p) => ownedProj[p.projectId] === uid);
        appProjects = scopedProj.length;
        for (const p of scopedProj) {
          for (const env of p.environments || []) {
            const svcs = [...(env.applications || []), ...(env.compose || []), ...(env.postgres || []), ...(env.redis || [])];
            appServicesTotal += svcs.length;
            appServicesRunning += svcs.filter((x) => !x.applicationStatus || x.applicationStatus === 'done' || x.applicationStatus === 'running').length;
          }
        }
      }

      // 4. Domains, Email Hosting & API Keys
      const ownedEmailDomains = state.resources?.emailDomains || {};
      let emailDomainsCount = isAdmin
        ? Object.keys(ownedEmailDomains).length
        : Object.values(ownedEmailDomains).filter((u) => u === uid).length;
      const ownedMailboxes = state.resources?.mailboxes || {};
      let mailboxesCount = isAdmin
        ? Object.keys(ownedMailboxes).length
        : Object.values(ownedMailboxes).filter((u) => u === uid).length;
      if (isAdmin && mailRes.status === 'fulfilled' && Array.isArray(mailRes.value)) {
        const stalDoms = mailRes.value[0]?.[1]?.list;
        if (Array.isArray(stalDoms)) emailDomainsCount = Math.max(emailDomainsCount, stalDoms.length);
        const stalBoxes = (mailRes.value[1]?.[1]?.list || []).filter((a) => a['@type'] === 'User');
        mailboxesCount = Math.max(mailboxesCount, stalBoxes.length);
      }
      const savedKeys = Object.values(state.resources?.savedApiKeys || {});
      const activeKeysCount = savedKeys.filter((k) => !k.revoked && (isAdmin || k.userId === uid)).length;
      const deletedDomMap = state.resources?.deletedDomains || {};
      const ownedResDomains = Object.entries(state.resources?.domains || {}).filter(([dk, u]) => !deletedDomMap[dk] && (isAdmin || u === uid)).length;
      let domainsCount = Math.max(ownedResDomains, (state.domains || []).filter((d) => isAdmin || d.userId === uid).length);
      if (isAdmin) {
        const liveDoms = domRes.status === 'fulfilled'
          ? (domRes.value?.domains || []).filter((d) => !deletedDomMap[String(d.domainName || '').toLowerCase()])
          : null;
        if (Array.isArray(liveDoms)) domainsCount = Math.max(domainsCount, liveDoms.length);
      }
      const activeSubscriptions = (state.subscriptions || []).filter((s) => (isAdmin || s.userId === uid) && s.status === 'active' && Number(s.paidUntil || 0) > Date.now()).length;

      const snapshotsCount = (state.snapshots || []).filter((s) => isAdmin || s.userId === uid).length;
      const dailySeries = [];
      let monthRequests = 0;
      let monthWeightedTokens = 0;
      let monthInputTokens = 0;
      let monthOutputTokens = 0;
      const monthModelMap = {};

      for (let day = 1; day <= daysInMonth; day++) {
        const dt = `${selectedMonth}-${String(day).padStart(2, '0')}`;
        const dayObj = det.byDate?.[dt] || { requests: 0, inputTokens: 0, outputTokens: 0, weightedTokens: 0, byModel: {} };
        const dReq = Number(dayObj.requests || 0);
        const dTok = Number(dayObj.weightedTokens || 0);
        monthRequests += dReq;
        monthWeightedTokens += dTok;
        monthInputTokens += Number(dayObj.inputTokens || 0);
        monthOutputTokens += Number(dayObj.outputTokens || 0);
        for (const [mName, mv] of Object.entries(dayObj.byModel || {})) {
          if (!monthModelMap[mName]) monthModelMap[mName] = { requests: 0, inputTokens: 0, outputTokens: 0, weightedTokens: 0 };
          monthModelMap[mName].requests += Number(mv.requests || 0);
          monthModelMap[mName].inputTokens += Number(mv.inputTokens || 0);
          monthModelMap[mName].outputTokens += Number(mv.outputTokens || 0);
          monthModelMap[mName].weightedTokens += Number(mv.weightedTokens || 0);
        }
        dailySeries.push({ date: dt, requests: dReq, weightedTokens: dTok, byModel: dayObj.byModel || {} });
      }

      if (selectedMonth === currentMonth && monthRequests > 0 && monthInputTokens === 0 && Number(det.inputTokens || 0) > 0) {
        monthInputTokens = Number(det.inputTokens || 0);
        monthOutputTokens = Number(det.outputTokens || 0);
        for (const [mName, mv] of Object.entries(det.byModel || {})) {
          if (monthModelMap[mName] && monthModelMap[mName].inputTokens === 0) {
            monthModelMap[mName].inputTokens = Number(mv.inputTokens || 0);
            monthModelMap[mName].outputTokens = Number(mv.outputTokens || 0);
          }
        }
      }
      if (selectedMonth === currentMonth && allTimeWeighted > 0 && monthWeightedTokens === 0 && Object.keys(det.byDate || {}).length === 0) {
        const todayDt = new Date().toISOString().slice(0, 10);
        const target = dailySeries.find((d) => d.date === todayDt) || dailySeries[dailySeries.length - 1];
        if (target) {
          target.weightedTokens = allTimeWeighted;
          target.requests = Number(det.totalRequests || 0);
          target.byModel = det.byModel || {};
        }
        monthWeightedTokens = allTimeWeighted;
        monthRequests = Number(det.totalRequests || 0);
        monthInputTokens = Number(det.inputTokens || 0);
        monthOutputTokens = Number(det.outputTokens || 0);
        Object.assign(monthModelMap, det.byModel || {});
      }

      const topModels = Object.entries(monthModelMap)
        .map(([model, v]) => ({ model, ...v }))
        .sort((a, b) => (b.weightedTokens || 0) - (a.weightedTokens || 0));

      return sendJson(res, 200, {
        user: { email: authUser.email, role: authUser.role },
        ai: {
          month: selectedMonth,
          weightedTokens: monthWeightedTokens,
          allTimeWeightedTokens: allTimeWeighted,
          tokenLimit: isAdmin ? null : Number(state.pricing?.aiTokenLimit || 5000000),
          unlimited: isAdmin,
          totalRequests: monthRequests,
          inputTokens: monthInputTokens,
          outputTokens: monthOutputTokens,
          hasActivePass,
          topModels,
          dailySeries,
        },
        sandboxes: { total: sandboxesTotal, running: sandboxesRunning },
        appHosting: { projects: appProjects, runningServices: appServicesRunning, totalServices: appServicesTotal },
        domains: { count: domainsCount },
        snapshots: { count: snapshotsCount },
        email: { domains: emailDomainsCount, mailboxes: mailboxesCount },
        apiKeys: { active: activeKeysCount },
        subscriptions: { active: activeSubscriptions },
      });
    }

    // --- Sandbox Snapshots & Images ---
    if (req.method === 'GET' && pathname === '/paas/snapshots') {
      const authUser = await getAuthUser(req);
      const state = await loadPlatformState();
      const custom = (state.snapshots || []).filter((s) => !authUser || authUser.role === 'admin' || s.userId === authUser.id);
      return sendJson(res, 200, { snapshots: custom });
    }

    if (req.method === 'POST' && pathname === '/paas/snapshots') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Snapshot name is required' });
      const baseImage = String(body.baseImage || 'iecloudbase/iesandbox:latest').trim() || 'iecloudbase/iesandbox:latest';
      const setupScript = String(body.setupScript || '').trim();
      const description = String(body.description || '').trim();
      const fromSandboxId = String(body.fromSandboxId || '').trim();
      const snap = {
        id: 'snap_' + crypto.randomBytes(6).toString('hex'),
        userId: authUser.id,
        email: authUser.email,
        name,
        baseImage,
        setupScript,
        description: description || (fromSandboxId ? `Snapshot template from sandbox ${fromSandboxId.slice(0, 8)}` : 'Custom sandbox image & bootstrap template'),
        fromSandboxId: fromSandboxId || null,
        isDefault: false,
        createdAt: new Date().toISOString(),
      };
      const state = await loadPlatformState();
      if (!Array.isArray(state.snapshots)) state.snapshots = [];
      state.snapshots.unshift(snap);
      await savePlatformState(state);
      return sendJson(res, 201, { snapshot: snap });
    }

    const snapDelMatch = pathname.match(/^\/paas\/snapshots\/([^/]+)$/);
    if (snapDelMatch && req.method === 'DELETE') {
      const authUser = await getAuthUser(req);
      if (!authUser) return sendJson(res, 401, { error: 'Sign in required' });
      const snapId = decodeURIComponent(snapDelMatch[1]);
      if (snapId === 'default') return sendJson(res, 400, { error: 'Cannot delete built-in default snapshot' });
      const state = await loadPlatformState();
      const idx = (state.snapshots || []).findIndex((s) => s.id === snapId);
      if (idx === -1) return sendJson(res, 404, { error: 'Snapshot not found' });
      if (authUser.role !== 'admin' && state.snapshots[idx].userId !== authUser.id) {
        return sendJson(res, 403, { error: 'Access denied' });
      }
      state.snapshots.splice(idx, 1);
      await savePlatformState(state);
      return sendJson(res, 200, { deleted: true, id: snapId });
    }

    if (req.method === 'POST' && pathname === '/paas/postgres') {
      const body = await readBody(req);
      const rawName = (body.name || '').trim();
      const safeSlug = rawName.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!safeSlug) return sendJson(res, 400, { error: 'Valid database name is required' });
      const pgComputePrices = {
        free: 0,
        'basic-256mb': 6,
        'basic-1gb': 19,
        'basic-2gb': 40,
        'basic-4gb': 75,
        'pro-4gb': 100,
        'pro-8gb': 200,
        'pro-16gb': 400,
      };
      const computePlan = String(body.computePlan || 'basic-256mb').toLowerCase();
      const computeUsd = pgComputePrices[computePlan] ?? 6;
      const storageGb = Math.max(0, Number(body.storageGb ?? 15) || 0);
      const pgAmountUsd = Number((computeUsd + storageGb * 0.3).toFixed(2));
      const gate = await requirePaidOrAdmin(req, res, { action: 'postgres', amountUsd: pgAmountUsd, deferConsume: true });
      if (!gate.allowed) return;
      const projects = await dokploy('/api/project.all');
      const targetProj = (projects || []).find((p) => p.projectId === body.projectId) || (projects || []).find((p) => p.name.toLowerCase() === 'iecloudbase') || projects?.[0];
      const envObj = (targetProj?.environments || []).find((e) => e.environmentId === body.environmentId) || targetProj?.environments?.[0];
      const envId = envObj?.environmentId;
      if (!envId) return sendJson(res, 400, { error: 'No project environment found' });
      const randSuffix = Math.random().toString(36).slice(2, 7);
      const dbName = (body.databaseName || `${safeSlug.replace(/-/g, '_')}_${randSuffix}`).trim();
      const dbUser = (body.databaseUser || `pg_${randSuffix}`).trim();
      const dbPass = (body.databasePassword || Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).trim();
      const pgVersion = String(body.version || '18').replace(/[^0-9]/g, '') || '18';
      const pg = await dokploy('/api/postgres.create', {
        method: 'POST',
        body: JSON.stringify({
          name: rawName,
          appName: safeSlug,
          databaseName: dbName,
          databaseUser: dbUser,
          databasePassword: dbPass,
          dockerImage: `postgres:${pgVersion}`,
          environmentId: envId,
        }),
      });
      await dokploy('/api/postgres.deploy', { method: 'POST', body: JSON.stringify({ postgresId: pg.postgresId }) });
      if (gate.consume) await gate.consume(pg.postgresId, rawName);
      await recordResourceOwnership('services', pg.postgresId, gate.user, {
        name: rawName,
        plan: `postgres-${computePlan}`,
        amountUsd: gate.prePaidSub ? 0 : pgAmountUsd,
        paymentRef: gate.payment?.reference,
      });
      return sendJson(res, 201, { postgres: pg });
    }

    if (req.method === 'POST' && pathname === '/paas/redis') {
      const body = await readBody(req);
      const rawName = (body.name || '').trim();
      const safeSlug = rawName.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!safeSlug) return sendJson(res, 400, { error: 'Valid Key Value name is required' });
      const kvComputePrices = {
        free: 0,
        '256mb': 10,
        '1g': 20,
        '3g': 60,
        '5g': 100,
        '10g': 200,
        '20g': 350,
        '40g': 600,
        '50g': 750,
      };
      const computePlan = String(body.computePlan || '256mb').toLowerCase();
      const kvAmountUsd = kvComputePrices[computePlan] ?? 10;
      const gate = await requirePaidOrAdmin(req, res, { action: 'redis', amountUsd: kvAmountUsd, deferConsume: true });
      if (!gate.allowed) return;
      const projects = await dokploy('/api/project.all');
      const targetProj = (projects || []).find((p) => p.projectId === body.projectId) || (projects || []).find((p) => p.name.toLowerCase() === 'iecloudbase') || projects?.[0];
      const envObj = (targetProj?.environments || []).find((e) => e.environmentId === body.environmentId) || targetProj?.environments?.[0];
      const envId = envObj?.environmentId;
      if (!envId) return sendJson(res, 400, { error: 'No project environment found' });
      const dbPass = (body.databasePassword || Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)).trim();
      const rd = await dokploy('/api/redis.create', {
        method: 'POST',
        body: JSON.stringify({
          name: rawName,
          appName: safeSlug,
          databasePassword: dbPass,
          environmentId: envId,
        }),
      });
      await dokploy('/api/redis.deploy', { method: 'POST', body: JSON.stringify({ redisId: rd.redisId }) });
      if (gate.consume) await gate.consume(rd.redisId, rawName);
      await recordResourceOwnership('services', rd.redisId, gate.user, {
        name: rawName,
        plan: `redis-${computePlan}`,
        amountUsd: gate.prePaidSub ? 0 : kvAmountUsd,
        paymentRef: gate.payment?.reference,
      });
      return sendJson(res, 201, { redis: rd });
    }

    // --- GitHub / Git Provider (Composio Managed OAuth + Fallback) & Blueprint Inspection ---
    function getComposioEntityId(user) {
      return user && user.role !== 'admin' ? `iecloudbase-${user.id}` : COMPOSIO_USER_ID;
    }
    async function readGitConfigForUser(user) {
      if (!user || user.role === 'admin') return readGitConfig();
      const pState = await loadPlatformState();
      return pState.gitConfigs?.[user.id] || { connected: false };
    }
    async function writeGitConfigForUser(user, cfg) {
      if (!user || user.role === 'admin') return writeGitConfig(cfg);
      const pState = await loadPlatformState();
      if (!pState.gitConfigs) pState.gitConfigs = {};
      pState.gitConfigs[user.id] = cfg;
      await savePlatformState(pState);
    }

    if (req.method === 'POST' && pathname === '/paas/git/composio/initiate') {
      const authUser = await getAuthUser(req);
      const body = await readBody(req);
      const provider = ['github', 'gitlab', 'bitbucket'].includes((body.provider || '').toLowerCase())
        ? body.provider.toLowerCase()
        : 'github';
      const authConfigId = await getOrCreateComposioAuthConfig(provider);
      const link = await composioFetch('/connected_accounts/link', {
        method: 'POST',
        body: JSON.stringify({
          auth_config_id: authConfigId,
          user_id: getComposioEntityId(authUser),
          callback_url: `http://localhost:${PORT}/paas/git/composio/callback?provider=${encodeURIComponent(provider)}`,
        }),
      });
      return sendJson(res, 200, {
        provider,
        redirectUrl: link.redirect_url,
        connectedAccountId: link.connected_account_id,
      });
    }

    if (req.method === 'GET' && pathname === '/paas/git/composio/callback') {
      const provider = url.searchParams.get('provider') || 'github';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html>
<html><head><title>Connected — ieCloudbase</title></head>
<body style="font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f8fafc;color:#111827;">
  <div style="text-align:center;padding:24px;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 4px 16px rgba(0,0,0,0.06);">
    <h2 style="margin:0 0 8px;">Connected ${provider.toUpperCase()}</h2>
    <p style="margin:0;color:#6b7280;font-size:14px;">Returning to ieCloudbase...</p>
  </div>
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage({ type: 'iecloudbase-git-connected', provider: ${JSON.stringify(provider)} }, '*');
      }
    } catch {}
    setTimeout(() => { window.close(); }, 600);
  </script>
</body></html>`);
    }

    if (req.method === 'GET' && pathname === '/paas/git/config') {
      const authUser = await getAuthUser(req);
      const entityId = getComposioEntityId(authUser);
      const [ghAcc, glAcc, bbAcc] = await Promise.all([
        getActiveComposioAccount('github', entityId),
        getActiveComposioAccount('gitlab', entityId),
        getActiveComposioAccount('bitbucket', entityId),
      ]);
      const cfg = await readGitConfigForUser(authUser);
      let ghUsername = cfg.username || '';
      let ghAvatar = cfg.avatarUrl || '';
      let ghConnected = Boolean(cfg.connected && cfg.username);
      let ghVia = ghConnected ? 'manual' : '';
      let ghRepoCount = cfg.repoCount || 0;

      if (ghAcc?.id) {
        ghConnected = true;
        ghVia = 'composio';
        try {
          const me = await composioGitHubProxy('/user', ghAcc.id, entityId);
          if (me?.login) {
            ghUsername = me.login;
            ghAvatar = me.avatar_url || '';
            ghRepoCount = (me.public_repos || 0) + (me.total_private_repos || 0);
          }
        } catch {}
      }

      return sendJson(res, 200, {
        connected: ghConnected,
        provider: 'github',
        via: ghVia,
        composioEnabled: Boolean(COMPOSIO_KEY),
        username: ghUsername,
        avatarUrl: ghAvatar,
        repoCount: ghRepoCount,
        hasToken: Boolean(cfg.token || ghAcc?.id),
        providers: {
          github: { connected: ghConnected, username: ghUsername, via: ghVia, accountId: ghAcc?.id || null },
          gitlab: { connected: Boolean(glAcc?.id), accountId: glAcc?.id || null },
          bitbucket: { connected: Boolean(bbAcc?.id), accountId: bbAcc?.id || null },
        },
      });
    }

    if (req.method === 'POST' && pathname === '/paas/git/connect') {
      const authUser = await getAuthUser(req);
      const body = await readBody(req);
      const token = (body.token || '').trim();
      let username = (body.username || '').trim().replace(/^@/, '');
      if (!token && !username) return sendJson(res, 400, { error: 'Provide a GitHub username or Personal Access Token' });
      let profile;
      if (token) {
        profile = await githubFetch('/user', token);
        username = profile.login;
      } else {
        profile = await githubFetch(`/users/${encodeURIComponent(username)}`);
      }
      const repos = token
        ? await githubFetch('/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member', token)
        : await githubFetch(`/users/${encodeURIComponent(username)}/repos?sort=updated&per_page=100`);
      const cfg = {
        provider: 'github',
        username,
        token,
        avatarUrl: profile.avatar_url || '',
        repoCount: Array.isArray(repos) ? repos.length : (profile.public_repos || 0),
        connected: true,
      };
      await writeGitConfigForUser(authUser, cfg);
      return sendJson(res, 200, {
        connected: true,
        username: cfg.username,
        avatarUrl: cfg.avatarUrl,
        repoCount: cfg.repoCount,
        hasToken: Boolean(token),
      });
    }

    if (req.method === 'DELETE' && pathname === '/paas/git/connect') {
      const authUser = await getAuthUser(req);
      const entityId = getComposioEntityId(authUser);
      const provider = (url.searchParams.get('provider') || 'github').toLowerCase();
      const acc = await getActiveComposioAccount(provider, entityId);
      if (acc?.id) {
        try { await composioFetch(`/connected_accounts/${encodeURIComponent(acc.id)}`, { method: 'DELETE' }); } catch {}
      }
      if (provider === 'github') {
        await writeGitConfigForUser(authUser, { provider: 'github', username: '', token: '', avatarUrl: '', repoCount: 0, connected: false });
      }
      return sendJson(res, 200, { disconnected: true });
    }

    if (req.method === 'GET' && pathname === '/paas/git/repos') {
      const authUser = await getAuthUser(req);
      const entityId = getComposioEntityId(authUser);
      const ghAcc = await getActiveComposioAccount('github', entityId);
      const cfg = await readGitConfigForUser(authUser);
      let raw = [];
      let username = cfg.username || '';
      if (ghAcc?.id) {
        raw = await composioGitHubProxy('/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member', ghAcc.id, entityId);
        if (!username && Array.isArray(raw) && raw[0]?.owner?.login) username = raw[0].owner.login;
      } else if (cfg.connected && cfg.username) {
        raw = cfg.token
          ? await githubFetch('/user/repos?sort=updated&per_page=100&affiliation=owner,collaborator,organization_member', cfg.token)
          : await githubFetch(`/users/${encodeURIComponent(cfg.username)}/repos?sort=updated&per_page=100`);
      } else {
        return sendJson(res, 200, { connected: false, repos: [] });
      }
      const repos = (Array.isArray(raw) ? raw : []).map((r) => ({
        id: r.id,
        fullName: r.full_name,
        owner: r.owner?.login || username,
        name: r.name,
        private: Boolean(r.private),
        defaultBranch: r.default_branch || 'main',
        updatedAt: r.pushed_at || r.updated_at,
        cloneUrl: r.clone_url,
        htmlUrl: r.html_url,
      }));
      return sendJson(res, 200, { connected: true, username, repoCount: repos.length, repos });
    }

    if (req.method === 'GET' && pathname === '/paas/git/branches') {
      const authUser = await getAuthUser(req);
      const entityId = getComposioEntityId(authUser);
      const slug = parseRepoSlug(url.searchParams.get('repo') || '');
      if (!slug) return sendJson(res, 400, { error: 'Valid repo (owner/repo) required' });
      const ghAcc = await getActiveComposioAccount('github', entityId);
      const cfg = await readGitConfigForUser(authUser);
      try {
        const list = ghAcc?.id
          ? await composioGitHubProxy(`/repos/${slug}/branches?per_page=50`, ghAcc.id, entityId)
          : await githubFetch(`/repos/${slug}/branches?per_page=50`, cfg.token || '');
        return sendJson(res, 200, { branches: (Array.isArray(list) ? list : []).map((b) => b.name) });
      } catch {
        return sendJson(res, 200, { branches: ['main', 'master'] });
      }
    }

    if (req.method === 'POST' && pathname === '/paas/blueprints/inspect') {
      const authUser = await getAuthUser(req);
      const entityId = getComposioEntityId(authUser);
      const body = await readBody(req);
      const slug = parseRepoSlug(body.repo || '');
      const branch = (body.branch || 'main').trim();
      const filePath = (body.path || 'render.yaml').trim().replace(/^\/+/, '');
      if (!slug) return sendJson(res, 400, { error: 'Valid GitHub repository (owner/repo or URL) is required' });
      const ghAcc = await getActiveComposioAccount('github', entityId);
      const cfg = await readGitConfigForUser(authUser);
      const apiPath = `/repos/${slug}/contents/${encodeURIComponent(filePath).replace(/%2F/g, '/')}?ref=${encodeURIComponent(branch)}`;
      try {
        const fileData = ghAcc?.id
          ? await composioGitHubProxy(apiPath, ghAcc.id, entityId)
          : await githubFetch(apiPath, cfg.token || '');
        const yamlText = fileData.encoding === 'base64'
          ? Buffer.from(fileData.content || '', 'base64').toString('utf-8')
          : (fileData.content || '');
        const summary = parseBlueprintSummary(yamlText, filePath);
        return sendJson(res, 200, {
          found: true,
          repo: slug,
          branch,
          path: filePath,
          format: summary.format,
          services: summary.items,
          requiredEnvVars: summary.requiredEnvVars || [],
          yaml: yamlText,
        });
      } catch (err) {
        return sendJson(res, 200, {
          found: false,
          repo: slug,
          branch,
          path: filePath,
          message: `Blueprint file ${filePath} not found on ${branch} branch.`,
          details: err.message,
        });
      }
    }

    if (req.method === 'POST' && pathname === '/paas/blueprints/deploy') {
      const pState = await loadPlatformState();
      const gate = await requirePaidOrAdmin(req, res, { action: 'blueprint', amountUsd: pState.pricing.prices.blueprint });
      if (!gate.allowed) return;
      const body = await readBody(req);
      const rawName = (body.name || '').trim();
      const safeSlug = rawName.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!safeSlug) return sendJson(res, 400, { error: 'Blueprint Name is required' });
      const slug = parseRepoSlug(body.repo || '');
      const branch = (body.branch || 'main').trim();
      const filePath = (body.path || 'render.yaml').trim();
      const yamlToDeploy = (body.yaml || '').trim();
      const projects = await dokploy('/api/project.all');
      const targetProj = (projects || []).find((p) => p.projectId === body.projectId) || (projects || []).find((p) => p.name.toLowerCase() === 'iecloudbase') || projects?.[0];
      const envId = targetProj?.environments?.[0]?.environmentId;
      if (!envId) return sendJson(res, 400, { error: 'No Dokploy project/environment found' });

      // 1. Render Blueprint (render.yaml): translate databases + services into real Dokploy Postgres & Applications
      if (body.format === 'render-blueprint' && yamlToDeploy) {
        const parsed = parseRenderYaml(yamlToDeploy);
        const dbConnections = {};
        const createdResources = [];

        // Provision databases first
        for (const db of parsed.databases) {
          const dbSlug = (db.name || `${safeSlug}-db`).toLowerCase().replace(/[^a-z0-9-]/g, '');
          const dbName = db.databaseName || dbSlug.replace(/-/g, '_');
          const dbUser = db.user || 'iecloud';
          const dbPass = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
          const pg = await dokploy('/api/postgres.create', {
            method: 'POST',
            body: JSON.stringify({
              name: db.name || dbSlug,
              appName: dbSlug,
              databaseName: dbName,
              databaseUser: dbUser,
              databasePassword: dbPass,
              environmentId: envId,
            }),
          });
          await dokploy('/api/postgres.deploy', { method: 'POST', body: JSON.stringify({ postgresId: pg.postgresId }) });
          const pgHost = pg.appName || dbSlug;
          dbConnections[db.name] = {
            connectionString: `postgres://${dbUser}:${dbPass}@${pgHost}:5432/${dbName}`,
            host: pgHost,
            port: '5432',
            database: dbName,
            user: dbUser,
            password: dbPass,
          };
          createdResources.push({ kind: 'postgres', id: pg.postgresId, name: db.name });
        }

        // Provision & wire web / private / worker services in 2 passes so fromService works in any order
        let primaryUrl = `https://${safeSlug}.${DOKPLOY_APPS_DOMAIN}`;
        const existingApps = targetProj?.environments?.[0]?.applications || [];
        const serviceConnections = {};
        const preparedServices = [];

        // Pass 1: Match or create every service and register its internal connection info
        for (let i = 0; i < parsed.services.length; i++) {
          const svc = parsed.services[i];
          const svcName = svc.name || rawName;
          const svcSlug = (parsed.services.length === 1 ? safeSlug : svcName.toLowerCase().replace(/[^a-z0-9-]/g, '')) || safeSlug;
          const matchedExisting = existingApps.find(
            (a) => (a.name || '').toLowerCase() === svcName.toLowerCase() || (a.appName || '').toLowerCase() === svcSlug.toLowerCase(),
          );
          const app = matchedExisting || await dokploy('/api/application.create', {
            method: 'POST',
            body: JSON.stringify({
              name: svcName,
              appName: svcSlug,
              environmentId: envId,
            }),
          });
          const applicationId = app.applicationId;
          const internalHost = app.appName || svcSlug;
          const svcPort = String(svc.port || '10000');
          const isPublicWeb = svc.type === 'web' || svc.type === 'static' || !svc.type;
          const connInfo = {
            host: internalHost,
            port: svcPort,
            hostport: `${internalHost}:${svcPort}`,
            url: isPublicWeb ? `https://${svcSlug}.${DOKPLOY_APPS_DOMAIN}` : `http://${internalHost}:${svcPort}`,
            type: svc.type || 'web',
            applicationId,
          };
          serviceConnections[svcName] = connInfo;
          serviceConnections[svcSlug] = connInfo;
          preparedServices.push({ svc, svcName, svcSlug, app, applicationId, internalHost, svcPort, isPublicWeb, idx: i });
        }

        // Pass 2: Configure source, persistent disks, envVars (fromDatabase + fromService), domains, and deploy
        // Deploy private/worker dependencies first, then public web services
        const deployOrder = [
          ...preparedServices.filter((p) => !p.isPublicWeb),
          ...preparedServices.filter((p) => p.isPublicWeb),
        ];

        for (const item of deployOrder) {
          const { svc, svcName, svcSlug, applicationId, isPublicWeb, idx } = item;
          let currentApp = null;
          const existingEnvMap = {};
          try {
            currentApp = await dokploy(`/api/application.one?applicationId=${encodeURIComponent(applicationId)}`);
            for (const line of String(currentApp?.env || '').split(/\r?\n/)) {
              const trimmed = line.trim();
              if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
              const eqIdx = trimmed.indexOf('=');
              const k = trimmed.slice(0, eqIdx).trim();
              const v = trimmed.slice(eqIdx + 1);
              if (k) existingEnvMap[k] = v;
            }
          } catch {}

          if (svc.runtime === 'image' || svc.image) {
            await dokploy('/api/application.saveDockerProvider', {
              method: 'POST',
              body: JSON.stringify({
                applicationId,
                dockerImage: svc.image || 'nginxdemos/hello',
                username: null,
                password: null,
                registryUrl: null,
              }),
            });
          } else {
            if (slug) {
              await dokploy('/api/application.saveGitProvider', {
                method: 'POST',
                body: JSON.stringify({
                  applicationId,
                  customGitUrl: `https://github.com/${slug}.git`,
                  customGitBranch: branch,
                  customGitBuildPath: '/',
                  watchPaths: null,
                }),
              });
            }

            if (svc.runtime === 'docker' || svc.dockerfilePath) {
              await dokploy('/api/application.saveBuildType', {
                method: 'POST',
                body: JSON.stringify({
                  applicationId,
                  buildType: 'dockerfile',
                  dockerfile: svc.dockerfilePath || './Dockerfile',
                  dockerContextPath: svc.dockerContext || '.',
                  dockerBuildStage: '',
                  herokuVersion: null,
                  railpackVersion: null,
                }),
              });
            }
          }

          if (svc.dockerCommand || svc.startCommand) {
            try {
              await dokploy('/api/application.update', {
                method: 'POST',
                body: JSON.stringify({
                  applicationId,
                  command: svc.dockerCommand || svc.startCommand,
                }),
              });
            } catch {}
          }

          // Attach persistent disk if specified in render.yaml (e.g. disk: { name, mountPath, sizeGB })
          if (svc.disk && svc.disk.mountPath) {
            try {
              const existingMounts = Array.isArray(currentApp?.mounts) ? currentApp.mounts : [];
              const alreadyMounted = existingMounts.find((m) => m.mountPath === svc.disk.mountPath);
              if (!alreadyMounted) {
                const volName = (svc.disk.name || `${svcSlug}-disk`).toLowerCase().replace(/[^a-z0-9-_]/g, '');
                const createdMount = await dokploy('/api/mounts.create', {
                  method: 'POST',
                  body: JSON.stringify({
                    type: 'volume',
                    volumeName: volName,
                    mountPath: svc.disk.mountPath,
                    serviceType: 'application',
                    serviceId: applicationId,
                  }),
                });
                const sizes = readDiskSizes();
                sizes[applicationId] = svc.disk.sizeGB;
                if (createdMount?.mountId) sizes[`mount:${createdMount.mountId}`] = svc.disk.sizeGB;
                writeDiskSizes(sizes);
              } else {
                const sizes = readDiskSizes();
                sizes[applicationId] = svc.disk.sizeGB;
                if (alreadyMounted.mountId) sizes[`mount:${alreadyMounted.mountId}`] = svc.disk.sizeGB;
                writeDiskSizes(sizes);
              }
            } catch {}
          }

          // Resolve envVars (static values, generateValue, fromDatabase, fromService, and sync:false)
          const envLines = [];
          let port = parseInt(svc.port || '10000', 10) || 10000;
          let hasPort = false;
          for (const ev of svc.envVars || []) {
            if (!ev.key) continue;
            if (ev.key.toUpperCase() === 'PORT') {
              hasPort = true;
              const pNum = parseInt(ev.value || String(port), 10);
              if (!Number.isNaN(pNum)) port = pNum;
            }
            if (ev.fromDatabase?.name && dbConnections[ev.fromDatabase.name]) {
              const prop = ev.fromDatabase.property || 'connectionString';
              const resolved = dbConnections[ev.fromDatabase.name][prop] ?? dbConnections[ev.fromDatabase.name].connectionString;
              envLines.push(`${ev.key}=${resolved}`);
            } else if (ev.fromService?.name && serviceConnections[ev.fromService.name]) {
              const svcConn = serviceConnections[ev.fromService.name];
              const prop = (ev.fromService.property || 'host').toLowerCase();
              const resolved = prop === 'hostport'
                ? svcConn.hostport
                : prop === 'port'
                  ? svcConn.port
                  : prop === 'url'
                    ? svcConn.url
                    : svcConn.host;
              envLines.push(`${ev.key}=${resolved}`);
            } else if (ev.generateValue) {
              if (existingEnvMap[ev.key] !== undefined) {
                envLines.push(`${ev.key}=${existingEnvMap[ev.key]}`);
              } else {
                const rand = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
                envLines.push(`${ev.key}=${rand}`);
              }
            } else if (ev.sync === false) {
              if (body.envOverrides?.[ev.key] !== undefined) {
                envLines.push(`${ev.key}=${body.envOverrides[ev.key]}`);
              } else if (existingEnvMap[ev.key] !== undefined) {
                envLines.push(`${ev.key}=${existingEnvMap[ev.key]}`);
              }
            } else if (ev.value !== undefined) {
              const overrideVal = body.envOverrides?.[ev.key];
              envLines.push(`${ev.key}=${overrideVal !== undefined ? overrideVal : ev.value}`);
            }
          }
          // Apply any additional user-supplied envOverrides not already in render.yaml
          const existingKeys = new Set(envLines.map((l) => l.split('=')[0]));
          for (const [k, v] of Object.entries(body.envOverrides || {})) {
            if (k && !existingKeys.has(k)) {
              envLines.push(`${k}=${v}`);
              existingKeys.add(k);
            }
          }
          // Preserve any existing custom / secret env vars on the service not overwritten above
          for (const [k, v] of Object.entries(existingEnvMap)) {
            if (k && !existingKeys.has(k)) {
              envLines.push(`${k}=${v}`);
              existingKeys.add(k);
            }
          }
          if (!hasPort && isPublicWeb) envLines.push(`PORT=${port}`);

          if (envLines.length > 0) {
            await dokploy('/api/application.saveEnvironment', {
              method: 'POST',
              body: JSON.stringify({
                applicationId,
                env: envLines.join('\n'),
                buildArgs: null,
                buildSecrets: null,
                createEnvFile: true,
              }),
            });
          }

          const host = `${svcSlug}.${DOKPLOY_APPS_DOMAIN}`;
          if (idx === 0 || isPublicWeb) primaryUrl = `https://${host}`;
          if (isPublicWeb) {
            await dokploy('/api/domain.create', {
              method: 'POST',
              body: JSON.stringify({
                applicationId,
                host,
                port,
                https: true,
                certificateType: 'letsencrypt',
                domainType: 'application',
              }),
            });
          }

          await dokploy('/api/application.deploy', {
            method: 'POST',
            body: JSON.stringify({ applicationId }),
          });
          await recordResourceOwnership('services', applicationId, gate.user, { name: svcName, plan: 'blueprint', amountUsd: idx === 0 ? pState.pricing.prices.blueprint : 0, paymentRef: gate.payment?.reference });
          createdResources.push({
            kind: 'web',
            type: svc.type || 'web',
            id: applicationId,
            name: svcName,
            host: item.internalHost,
            port: String(port),
            disk: svc.disk || null,
            url: isPublicWeb ? `https://${host}` : `internal://${item.internalHost}:${port}`,
          });
        }

        return sendJson(res, 201, {
          blueprint: {
            name: rawName,
            repo: slug,
            branch,
            path: filePath,
            url: primaryUrl,
            resources: createdResources,
          },
        });
      }

      // 2. Docker Compose Blueprint (docker-compose.yml / compose.yaml)
      const cmp = await dokploy('/api/compose.create', {
        method: 'POST',
        body: JSON.stringify({
          name: rawName,
          appName: safeSlug,
          environmentId: envId,
          composeType: 'docker-compose',
        }),
      });
      if (yamlToDeploy) {
        await dokploy('/api/compose.update', {
          method: 'POST',
          body: JSON.stringify({ composeId: cmp.composeId, composeFile: yamlToDeploy }),
        });
      } else if (slug) {
        await dokploy('/api/compose.update', {
          method: 'POST',
          body: JSON.stringify({
            composeId: cmp.composeId,
            sourceType: 'git',
            customGitUrl: `https://github.com/${slug}.git`,
            customGitBranch: branch,
            composePath: `./${filePath.replace(/^\.\//, '')}`,
          }),
        });
      }
      await dokploy('/api/compose.deploy', {
        method: 'POST',
        body: JSON.stringify({ composeId: cmp.composeId }),
      });
      return sendJson(res, 201, {
        blueprint: {
          id: cmp.composeId,
          name: rawName,
          repo: slug,
          branch,
          path: filePath,
          url: `https://${safeSlug}.${DOKPLOY_APPS_DOMAIN}`,
        },
      });
    }

    const paasDepLogs = pathname.match(/^\/paas\/deployments\/([^/]+)\/logs$/);
    if (paasDepLogs && req.method === 'GET') {
      const depId = decodeURIComponent(paasDepLogs[1]);
      const raw = await dokploy(`/api/deployment.readLogs?deploymentId=${encodeURIComponent(depId)}`);
      const text = typeof raw === 'string' ? raw : (raw?.raw ?? JSON.stringify(raw ?? '', null, 2));
      return sendJson(res, 200, { deploymentId: depId, logs: text });
    }

    const paasSvcLogs = pathname.match(/^\/paas\/services\/(web|blueprint|postgres|redis)\/([^/]+)\/logs$/);
    if (paasSvcLogs && req.method === 'GET') {
      const kind = paasSvcLogs[1];
      const id = decodeURIComponent(paasSvcLogs[2]);
      const tail = parseInt(url.searchParams.get('tail') || '200', 10);
      let raw = '';
      if (kind === 'web') raw = await dokploy(`/api/application.readLogs?applicationId=${encodeURIComponent(id)}&tail=${tail}`);
      else if (kind === 'postgres') raw = await dokploy(`/api/postgres.readLogs?postgresId=${encodeURIComponent(id)}&tail=${tail}`);
      else if (kind === 'redis') raw = await dokploy(`/api/redis.readLogs?redisId=${encodeURIComponent(id)}&tail=${tail}`);
      else if (kind === 'blueprint') raw = await dokploy(`/api/compose.readLogs?composeId=${encodeURIComponent(id)}&tail=${tail}`);
      const text = typeof raw === 'string' ? raw : (raw?.raw ?? JSON.stringify(raw ?? '', null, 2));
      return sendJson(res, 200, { id, kind, logs: text });
    }

    const paasSvcGet = pathname.match(/^\/paas\/services\/(web|blueprint|postgres|redis)\/([^/]+)$/);
    if (paasSvcGet && req.method === 'GET') {
      const kind = paasSvcGet[1];
      const id = decodeURIComponent(paasSvcGet[2]);
      let containers = [];
      try {
        const allC = await dokploy('/api/docker.getContainers');
        if (Array.isArray(allC)) containers = allC;
      } catch {}

      if (kind === 'web') {
        const one = await dokploy(`/api/application.one?applicationId=${encodeURIComponent(id)}`);
        let domains = one.domains || [];
        try {
          const doms = await dokploy(`/api/domain.byApplicationId?applicationId=${encodeURIComponent(id)}`);
          if (Array.isArray(doms)) domains = doms;
        } catch {}
        const deployments = [...(one.deployments || [])].sort(
          (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime(),
        );
        const envList = (one.env || '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#') && l.includes('='))
          .map((l) => {
            const idx = l.indexOf('=');
            return { key: l.slice(0, idx).trim(), value: l.slice(idx + 1) };
          });
        const matchedContainers = containers.filter((c) => one.appName && (c.name || '').includes(one.appName));
        const primaryUrl = domains[0]
          ? `${domains[0].https ? 'https' : 'http'}://${domains[0].host}`
          : `https://${(one.appName || one.name).toLowerCase().replace(/[^a-z0-9-]/g, '-')}.${DOKPLOY_APPS_DOMAIN}`;
        return sendJson(res, 200, {
          service: {
            id: one.applicationId,
            kind: 'web',
            name: one.name,
            appName: one.appName,
            status: (one.applicationStatus || 'idle').toLowerCase() === 'done' ? 'deployed' : (one.applicationStatus || 'idle').toLowerCase(),
            sourceType: one.sourceType || 'docker',
            buildType: one.buildType || 'dockerfile',
            dockerImage: one.dockerImage || '',
            gitUrl: one.customGitUrl || '',
            gitBranch: one.customGitBranch || 'main',
            dockerfile: one.dockerfile || '',
            url: primaryUrl,
            domains,
            mounts: (one.mounts || []).map((m) => ({ ...m, sizeGB: readDiskSizes()[`mount:${m.mountId}`] || readDiskSizes()[one.applicationId] || 10 })),
            diskSizeGB: readDiskSizes()[one.applicationId] || 10,
            environmentId: one.environmentId || null,
            env: envList,
            envRaw: one.env || '',
            deployments,
            containers: matchedContainers,
          },
        });
      }

      if (kind === 'postgres') {
        const one = await dokploy(`/api/postgres.one?postgresId=${encodeURIComponent(id)}`);
        const matchedContainers = containers.filter((c) => one.appName && (c.name || '').includes(one.appName));
        const connStr = `postgres://${one.databaseUser}:${one.databasePassword}@${one.appName}:5432/${one.databaseName}`;
        return sendJson(res, 200, {
          service: {
            id: one.postgresId,
            kind: 'postgres',
            name: one.name,
            appName: one.appName,
            status: (one.applicationStatus || 'idle').toLowerCase() === 'done' ? 'available' : (one.applicationStatus || 'idle').toLowerCase(),
            runtime: 'PostgreSQL 16',
            host: one.appName,
            port: 5432,
            databaseName: one.databaseName,
            databaseUser: one.databaseUser,
            databasePassword: one.databasePassword,
            connectionString: connStr,
            mounts: (one.mounts || []).map((m) => ({ ...m, sizeGB: readDiskSizes()[`mount:${m.mountId}`] || readDiskSizes()[one.postgresId] || 10 })),
            diskSizeGB: readDiskSizes()[one.postgresId] || 10,
            environmentId: one.environmentId || null,
            containers: matchedContainers,
          },
        });
      }

      if (kind === 'redis') {
        const one = await dokploy(`/api/redis.one?redisId=${encodeURIComponent(id)}`);
        const matchedContainers = containers.filter((c) => one.appName && (c.name || '').includes(one.appName));
        const connStr = `redis://:${one.databasePassword}@${one.appName}:6379`;
        return sendJson(res, 200, {
          service: {
            id: one.redisId,
            kind: 'redis',
            name: one.name,
            appName: one.appName,
            status: (one.applicationStatus || 'idle').toLowerCase() === 'done' ? 'available' : (one.applicationStatus || 'idle').toLowerCase(),
            runtime: 'Key Value (Redis)',
            host: one.appName,
            port: 6379,
            databasePassword: one.databasePassword,
            connectionString: connStr,
            containers: matchedContainers,
          },
        });
      }

      const one = await dokploy(`/api/compose.one?composeId=${encodeURIComponent(id)}`);
      const deployments = [...(one.deployments || [])].sort(
        (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime(),
      );
      return sendJson(res, 200, {
        service: {
          id: one.composeId,
          kind: 'blueprint',
          name: one.name,
          appName: one.appName,
          status: (one.composeStatus || 'idle').toLowerCase() === 'done' ? 'deployed' : (one.composeStatus || 'idle').toLowerCase(),
          runtime: 'Blueprint (Compose)',
          composeFile: one.composeFile || '',
          deployments,
          containers: containers.filter((c) => one.appName && (c.name || '').includes(one.appName)),
        },
      });
    }

    const paasSvcEnv = pathname.match(/^\/paas\/services\/web\/([^/]+)\/env$/);
    if (paasSvcEnv && req.method === 'POST') {
      const id = decodeURIComponent(paasSvcEnv[1]);
      const body = await readBody(req);
      let envText = typeof body.envRaw === 'string' ? body.envRaw : '';
      if (Array.isArray(body.env)) {
        envText = body.env
          .filter((e) => e && e.key && e.key.trim())
          .map((e) => `${e.key.trim()}=${e.value ?? ''}`)
          .join('\n');
      }
      await dokploy('/api/application.saveEnvironment', {
        method: 'POST',
        body: JSON.stringify({
          applicationId: id,
          env: envText,
          buildArgs: null,
          buildSecrets: null,
          createEnvFile: true,
        }),
      });
      if (body.redeploy) {
        await dokploy('/api/application.deploy', { method: 'POST', body: JSON.stringify({ applicationId: id }) });
      }
      return sendJson(res, 200, { saved: true, redeployed: Boolean(body.redeploy) });
    }

    const paasSvcDomainAdd = pathname.match(/^\/paas\/services\/web\/([^/]+)\/domains$/);
    if (paasSvcDomainAdd && req.method === 'POST') {
      const id = decodeURIComponent(paasSvcDomainAdd[1]);
      const body = await readBody(req);
      const host = (body.host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (!host) return sendJson(res, 400, { error: 'Valid domain host is required' });
      const created = await dokploy('/api/domain.create', {
        method: 'POST',
        body: JSON.stringify({
          applicationId: id,
          host,
          port: parseInt(body.port || '80', 10),
          https: body.https !== false,
          certificateType: body.https === false ? 'none' : 'letsencrypt',
          domainType: 'application',
        }),
      });
      return sendJson(res, 201, { domain: created });
    }

    const paasSvcDomainDel = pathname.match(/^\/paas\/services\/web\/([^/]+)\/domains\/([^/]+)$/);
    if (paasSvcDomainDel && req.method === 'DELETE') {
      const domainId = decodeURIComponent(paasSvcDomainDel[2]);
      await dokploy('/api/domain.delete', { method: 'POST', body: JSON.stringify({ domainId }) });
      return sendJson(res, 200, { deleted: true });
    }

    const paasSvcRestart = pathname.match(/^\/paas\/services\/(web|blueprint|postgres|redis)\/([^/]+)\/restart$/);
    if (paasSvcRestart && req.method === 'POST') {
      const kind = paasSvcRestart[1];
      const id = decodeURIComponent(paasSvcRestart[2]);
      if (kind === 'web') await dokploy('/api/application.reload', { method: 'POST', body: JSON.stringify({ applicationId: id }) });
      else if (kind === 'postgres') await dokploy('/api/postgres.reload', { method: 'POST', body: JSON.stringify({ postgresId: id }) });
      else if (kind === 'redis') await dokploy('/api/redis.reload', { method: 'POST', body: JSON.stringify({ redisId: id }) });
      else if (kind === 'blueprint') await dokploy('/api/compose.deploy', { method: 'POST', body: JSON.stringify({ composeId: id }) });
      return sendJson(res, 200, { restarted: true });
    }

    const paasSvcRedeploy = pathname.match(/^\/paas\/services\/(web|blueprint|postgres|redis)\/([^/]+)\/redeploy$/);
    if (paasSvcRedeploy && req.method === 'POST') {
      const kind = paasSvcRedeploy[1];
      const id = decodeURIComponent(paasSvcRedeploy[2]);
      if (kind === 'web') await dokploy('/api/application.deploy', { method: 'POST', body: JSON.stringify({ applicationId: id }) });
      else if (kind === 'blueprint') await dokploy('/api/compose.deploy', { method: 'POST', body: JSON.stringify({ composeId: id }) });
      else if (kind === 'postgres') await dokploy('/api/postgres.deploy', { method: 'POST', body: JSON.stringify({ postgresId: id }) });
      else if (kind === 'redis') await dokploy('/api/redis.deploy', { method: 'POST', body: JSON.stringify({ redisId: id }) });
      return sendJson(res, 200, { deployed: true });
    }

    const paasSvcDel = pathname.match(/^\/paas\/services\/(web|blueprint|postgres|redis)\/([^/]+)$/);
    if (paasSvcDel && req.method === 'DELETE') {
      const kind = paasSvcDel[1];
      const id = decodeURIComponent(paasSvcDel[2]);
      if (kind === 'web') await dokploy('/api/application.delete', { method: 'POST', body: JSON.stringify({ applicationId: id }) });
      else if (kind === 'blueprint') await dokploy('/api/compose.delete', { method: 'POST', body: JSON.stringify({ composeId: id, deleteVolumes: false }) });
      else if (kind === 'postgres') await dokploy('/api/postgres.remove', { method: 'POST', body: JSON.stringify({ postgresId: id }) });
      else if (kind === 'redis') await dokploy('/api/redis.remove', { method: 'POST', body: JSON.stringify({ redisId: id }) });
      return sendJson(res, 200, { deleted: true });
    }

    // --- RECORDS STUDIO (Auth + Database + Storage/Disks for App Hosting Services) ---
    async function withUserPostgres(postgresId, fn) {
      const one = await dokploy(`/api/postgres.one?postgresId=${encodeURIComponent(postgresId)}`);
      if (!one?.postgresId) throw new Error('PostgreSQL service not found');
      const connStr = `postgres://${encodeURIComponent(one.databaseUser)}:${encodeURIComponent(one.databasePassword)}@${one.appName}:5432/${encodeURIComponent(one.databaseName)}`;
      const pool = new pg.Pool({ connectionString: connStr, max: 2, connectionTimeoutMillis: 6000 });
      try {
        return await fn(pool, one);
      } finally {
        await pool.end().catch(() => {});
      }
    }

    async function getPublicTableMeta(pool, tableName) {
      const tblCheck = await pool.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name = $1`,
        [tableName],
      );
      if (tblCheck.rows.length === 0) throw new Error(`Table "${tableName}" not found`);
      const colRes = await pool.query(
        `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1
         ORDER BY ordinal_position`,
        [tableName],
      );
      const pkRes = await pool.query(
        `SELECT a.attname AS column_name
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
         WHERE i.indrelid = $1::regclass AND i.indisprimary`,
        [`public."${tableName.replace(/"/g, '""')}"`],
      );
      return {
        columns: colRes.rows.map((r) => ({
          name: r.column_name,
          type: r.data_type,
          nullable: r.is_nullable === 'YES',
          hasDefault: r.column_default !== null,
        })),
        primaryKeys: pkRes.rows.map((r) => r.column_name),
      };
    }

    const pgTablesMatch = pathname.match(/^\/paas\/records\/postgres\/([^/]+)\/tables$/);
    if (pgTablesMatch && req.method === 'GET') {
      const pgId = decodeURIComponent(pgTablesMatch[1]);
      const tables = await withUserPostgres(pgId, async (pool) => {
        const resTbl = await pool.query(
          `SELECT t.table_name,
                  COALESCE(s.n_live_tup, 0)::bigint AS approx_rows
           FROM information_schema.tables t
           LEFT JOIN pg_stat_user_tables s ON s.relname = t.table_name AND s.schemaname = 'public'
           WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
           ORDER BY t.table_name`,
        );
        const colRes = await pool.query(
          `SELECT table_name, column_name, data_type
           FROM information_schema.columns
           WHERE table_schema = 'public'
           ORDER BY table_name, ordinal_position`,
        );
        const colsByTbl = {};
        for (const c of colRes.rows) {
          if (!colsByTbl[c.table_name]) colsByTbl[c.table_name] = [];
          colsByTbl[c.table_name].push({ name: c.column_name, type: c.data_type });
        }
        return resTbl.rows.map((r) => ({
          name: r.table_name,
          approxRows: Number(r.approx_rows || 0),
          columns: colsByTbl[r.table_name] || [],
        }));
      });
      return sendJson(res, 200, { tables });
    }

    const pgRowsMatch = pathname.match(/^\/paas\/records\/postgres\/([^/]+)\/rows$/);
    if (pgRowsMatch && req.method === 'GET') {
      const pgId = decodeURIComponent(pgRowsMatch[1]);
      const table = (url.searchParams.get('table') || '').trim();
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
      const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
      const search = (url.searchParams.get('search') || '').trim();
      if (!table) return sendJson(res, 400, { error: 'table query param is required' });

      const result = await withUserPostgres(pgId, async (pool) => {
        const meta = await getPublicTableMeta(pool, table);
        const qTable = `"${table.replace(/"/g, '""')}"`;
        let whereSql = '';
        const params = [];
        if (search && meta.columns.length > 0) {
          const likes = meta.columns.map((c) => `CAST("${c.name.replace(/"/g, '""')}" AS TEXT) ILIKE $1`);
          whereSql = `WHERE ${likes.join(' OR ')}`;
          params.push(`%${search}%`);
        }
        const countRes = await pool.query(`SELECT COUNT(*)::bigint AS cnt FROM ${qTable} ${whereSql}`, params);
        const orderCol = meta.primaryKeys[0] ? `"${meta.primaryKeys[0].replace(/"/g, '""')}" DESC` : 'ctid DESC';
        const dataRes = await pool.query(
          `SELECT ctid::text AS _ctid, * FROM ${qTable} ${whereSql} ORDER BY ${orderCol} LIMIT ${limit} OFFSET ${offset}`,
          params,
        );
        return {
          columns: meta.columns,
          primaryKeys: meta.primaryKeys,
          rows: dataRes.rows,
          total: Number(countRes.rows[0]?.cnt || 0),
        };
      });
      return sendJson(res, 200, result);
    }

    if (pgRowsMatch && req.method === 'POST') {
      const pgId = decodeURIComponent(pgRowsMatch[1]);
      const body = await readBody(req);
      const table = String(body.table || '').trim();
      const data = body.data && typeof body.data === 'object' ? body.data : {};
      if (!table) return sendJson(res, 400, { error: 'table is required' });

      const inserted = await withUserPostgres(pgId, async (pool) => {
        const meta = await getPublicTableMeta(pool, table);
        const validCols = new Set(meta.columns.map((c) => c.name));
        const keys = Object.keys(data).filter((k) => validCols.has(k) && data[k] !== undefined);
        const qTable = `"${table.replace(/"/g, '""')}"`;
        if (keys.length === 0) {
          const r = await pool.query(`INSERT INTO ${qTable} DEFAULT VALUES RETURNING ctid::text AS _ctid, *`);
          return r.rows[0];
        }
        const colSql = keys.map((k) => `"${k.replace(/"/g, '""')}"`).join(', ');
        const valSql = keys.map((_, i) => `$${i + 1}`).join(', ');
        const vals = keys.map((k) => (data[k] === '' ? null : data[k]));
        const r = await pool.query(`INSERT INTO ${qTable} (${colSql}) VALUES (${valSql}) RETURNING ctid::text AS _ctid, *`, vals);
        return r.rows[0];
      });
      return sendJson(res, 201, { row: inserted });
    }

    if (pgRowsMatch && req.method === 'PUT') {
      const pgId = decodeURIComponent(pgRowsMatch[1]);
      const body = await readBody(req);
      const table = String(body.table || '').trim();
      const where = body.where && typeof body.where === 'object' ? body.where : {};
      const data = body.data && typeof body.data === 'object' ? body.data : {};
      if (!table) return sendJson(res, 400, { error: 'table is required' });

      const updated = await withUserPostgres(pgId, async (pool) => {
        const meta = await getPublicTableMeta(pool, table);
        const validCols = new Set(meta.columns.map((c) => c.name));
        const setKeys = Object.keys(data).filter((k) => validCols.has(k));
        if (setKeys.length === 0) throw new Error('No valid columns to update');

        const params = [];
        const setParts = setKeys.map((k) => {
          params.push(data[k] === '' ? null : data[k]);
          return `"${k.replace(/"/g, '""')}" = $${params.length}`;
        });

        const whereParts = [];
        if (meta.primaryKeys.length > 0 && meta.primaryKeys.every((pk) => where[pk] !== undefined)) {
          for (const pk of meta.primaryKeys) {
            params.push(where[pk]);
            whereParts.push(`"${pk.replace(/"/g, '""')}" = $${params.length}`);
          }
        } else if (where._ctid) {
          params.push(String(where._ctid));
          whereParts.push(`ctid = $${params.length}::tid`);
        } else {
          throw new Error('Primary key or _ctid is required to update row');
        }

        const qTable = `"${table.replace(/"/g, '""')}"`;
        const r = await pool.query(
          `UPDATE ${qTable} SET ${setParts.join(', ')} WHERE ${whereParts.join(' AND ')} RETURNING ctid::text AS _ctid, *`,
          params,
        );
        return r.rows[0] || null;
      });
      return sendJson(res, 200, { row: updated });
    }

    if (pgRowsMatch && req.method === 'DELETE') {
      const pgId = decodeURIComponent(pgRowsMatch[1]);
      const body = await readBody(req);
      const table = String(body.table || '').trim();
      const where = body.where && typeof body.where === 'object' ? body.where : {};
      if (!table) return sendJson(res, 400, { error: 'table is required' });

      const deleted = await withUserPostgres(pgId, async (pool) => {
        const meta = await getPublicTableMeta(pool, table);
        const params = [];
        const whereParts = [];
        if (meta.primaryKeys.length > 0 && meta.primaryKeys.every((pk) => where[pk] !== undefined)) {
          for (const pk of meta.primaryKeys) {
            params.push(where[pk]);
            whereParts.push(`"${pk.replace(/"/g, '""')}" = $${params.length}`);
          }
        } else if (where._ctid) {
          params.push(String(where._ctid));
          whereParts.push(`ctid = $${params.length}::tid`);
        } else {
          throw new Error('Primary key or _ctid is required to delete row');
        }
        const qTable = `"${table.replace(/"/g, '""')}"`;
        const r = await pool.query(`DELETE FROM ${qTable} WHERE ${whereParts.join(' AND ')}`, params);
        return r.rowCount;
      });
      return sendJson(res, 200, { deletedCount: deleted });
    }

    const DISK_SIZES_PATH = path.join(__dirname, '.iecloudbase-disks.json');
    function readDiskSizes() {
      try {
        if (fs.existsSync(DISK_SIZES_PATH)) return JSON.parse(fs.readFileSync(DISK_SIZES_PATH, 'utf-8')) || {};
      } catch {}
      return {};
    }
    function writeDiskSizes(map) {
      fs.writeFileSync(DISK_SIZES_PATH, JSON.stringify(map, null, 2), 'utf-8');
    }

    const paasDiskSizePut = pathname.match(/^\/paas\/services\/(web|postgres|redis)\/([^/]+)\/disk-size$/);
    if (paasDiskSizePut && req.method === 'PUT') {
      const id = decodeURIComponent(paasDiskSizePut[2]);
      const body = await readBody(req);
      const sizeGB = Math.min(1000, Math.max(1, Math.round(Number(body.sizeGB || 10))));
      const sizes = readDiskSizes();
      sizes[id] = sizeGB;
      if (body.mountId) sizes[`mount:${body.mountId}`] = sizeGB;
      writeDiskSizes(sizes);
      return sendJson(res, 200, { saved: true, sizeGB });
    }

    const paasMountCreate = pathname.match(/^\/paas\/services\/(web|postgres)\/([^/]+)\/mounts$/);
    if (paasMountCreate && req.method === 'POST') {
      const kind = paasMountCreate[1];
      const id = decodeURIComponent(paasMountCreate[2]);
      const body = await readBody(req);
      const mountPath = String(body.mountPath || '').trim();
      const volumeName = String(body.volumeName || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '');
      const sizeGB = Math.min(1000, Math.max(1, Math.round(Number(body.sizeGB || 10))));
      if (!mountPath || mountPath === '/' || !volumeName) {
        return sendJson(res, 400, { error: 'Valid volumeName and mountPath (not "/") are required' });
      }
      const created = await dokploy('/api/mounts.create', {
        method: 'POST',
        body: JSON.stringify({
          type: 'volume',
          volumeName,
          mountPath,
          serviceType: kind === 'postgres' ? 'postgres' : 'application',
          serviceId: id,
        }),
      });
      if (created?.mountId) {
        const sizes = readDiskSizes();
        sizes[`mount:${created.mountId}`] = sizeGB;
        writeDiskSizes(sizes);
      }
      return sendJson(res, 201, { mount: created, sizeGB });
    }

    const paasMountDel = pathname.match(/^\/paas\/mounts\/([^/]+)$/);
    if (paasMountDel && req.method === 'DELETE') {
      const mountId = decodeURIComponent(paasMountDel[1]);
      await dokploy('/api/mounts.remove', { method: 'POST', body: JSON.stringify({ mountId }) });
      return sendJson(res, 200, { deleted: true });
    }

    const pgSqlMatch = pathname.match(/^\/paas\/records\/postgres\/([^/]+)\/sql$/);
    if (pgSqlMatch && req.method === 'POST') {
      const pgId = decodeURIComponent(pgSqlMatch[1]);
      const body = await readBody(req);
      const sql = String(body.sql || '').trim();
      if (!sql) return sendJson(res, 400, { error: 'sql query is required' });
      const t0 = Date.now();
      const out = await withUserPostgres(pgId, async (pool) => {
        const resSql = await pool.query(sql);
        const last = Array.isArray(resSql) ? resSql[resSql.length - 1] : resSql;
        return {
          command: last?.command || 'QUERY',
          rowCount: Number(last?.rowCount ?? (last?.rows?.length || 0)),
          fields: (last?.fields || []).map((f) => f.name),
          rows: (last?.rows || []).slice(0, 500),
          durationMs: Date.now() - t0,
        };
      });
      return sendJson(res, 200, out);
    }

    if (pgTablesMatch && req.method === 'POST') {
      const pgId = decodeURIComponent(pgTablesMatch[1]);
      const body = await readBody(req);
      const rawName = String(body.name || '').trim().replace(/[^a-zA-Z0-9_]/g, '_');
      const cols = Array.isArray(body.columns) ? body.columns : [];
      if (!rawName || cols.length === 0) {
        return sendJson(res, 400, { error: 'Table name and at least one column are required' });
      }
      const allowedTypes = new Set(['uuid', 'serial', 'bigserial', 'text', 'varchar(255)', 'integer', 'bigint', 'boolean', 'numeric', 'jsonb', 'timestamptz', 'date']);
      const colDefs = cols.map((c) => {
        const cName = String(c.name || '').trim().replace(/[^a-zA-Z0-9_]/g, '_');
        const cType = allowedTypes.has(String(c.type || '').toLowerCase()) ? String(c.type).toLowerCase() : 'text';
        if (!cName) throw new Error('Invalid column name');
        const parts = [`"${cName}"`, cType];
        if (c.isPrimary) parts.push('PRIMARY KEY');
        else if (c.nullable === false) parts.push('NOT NULL');
        if (cType === 'uuid' && c.isPrimary) parts.push('DEFAULT gen_random_uuid()');
        if (cType === 'timestamptz' && /created_at|updated_at/i.test(cName)) parts.push('DEFAULT now()');
        return parts.join(' ');
      });
      await withUserPostgres(pgId, async (pool) => {
        await pool.query(`CREATE TABLE IF NOT EXISTS "public"."${rawName}" (${colDefs.join(', ')})`);
      });
      return sendJson(res, 201, { created: true, name: rawName });
    }

    const STORAGE_META_PATH = path.join(__dirname, '.iecloudbase-storage.json');
    function readStorageStore() {
      try {
        if (fs.existsSync(STORAGE_META_PATH)) return JSON.parse(fs.readFileSync(STORAGE_META_PATH, 'utf-8'));
      } catch {}
      return { buckets: [], objects: [] };
    }
    function writeStorageStore(store) {
      fs.writeFileSync(STORAGE_META_PATH, JSON.stringify(store, null, 2), 'utf-8');
    }

    const pgBucketsMatch = pathname.match(/^\/paas\/records\/postgres\/([^/]+)\/storage\/buckets$/);
    if (pgBucketsMatch && req.method === 'GET') {
      const pgId = decodeURIComponent(pgBucketsMatch[1]);
      const store = readStorageStore();
      const buckets = (store.buckets || [])
        .filter((b) => b.serviceId === pgId)
        .map((b) => ({
          ...b,
          fileCount: (store.objects || []).filter((o) => o.serviceId === pgId && o.bucket === b.name).length,
        }));
      return sendJson(res, 200, { buckets });
    }
    if (pgBucketsMatch && req.method === 'POST') {
      const pgId = decodeURIComponent(pgBucketsMatch[1]);
      const body = await readBody(req);
      const name = String(body.name || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '-');
      if (!name) return sendJson(res, 400, { error: 'Bucket name is required' });
      const store = readStorageStore();
      if (store.buckets.some((b) => b.serviceId === pgId && b.name === name)) {
        return sendJson(res, 409, { error: `Bucket "${name}" already exists` });
      }
      const bucket = {
        id: 'bkt_' + crypto.randomBytes(6).toString('hex'),
        serviceId: pgId,
        name,
        isPublic: Boolean(body.isPublic),
        maxSizeLabel: String(body.maxSizeLabel || '50 MB'),
        allowedMime: String(body.allowedMime || 'Any'),
        createdAt: new Date().toISOString(),
      };
      store.buckets.unshift(bucket);
      writeStorageStore(store);
      return sendJson(res, 201, { bucket });
    }
    if (pgBucketsMatch && req.method === 'DELETE') {
      const pgId = decodeURIComponent(pgBucketsMatch[1]);
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const store = readStorageStore();
      store.buckets = store.buckets.filter((b) => !(b.serviceId === pgId && b.name === name));
      store.objects = store.objects.filter((o) => !(o.serviceId === pgId && o.bucket === name));
      writeStorageStore(store);
      return sendJson(res, 200, { deleted: true });
    }

    const pgObjectsMatch = pathname.match(/^\/paas\/records\/postgres\/([^/]+)\/storage\/objects$/);
    if (pgObjectsMatch && req.method === 'GET') {
      const pgId = decodeURIComponent(pgObjectsMatch[1]);
      const bucket = String(url.searchParams.get('bucket') || '').trim();
      const store = readStorageStore();
      const objects = (store.objects || [])
        .filter((o) => o.serviceId === pgId && (!bucket || o.bucket === bucket))
        .map(({ dataBase64, ...rest }) => rest);
      return sendJson(res, 200, { objects });
    }
    if (pgObjectsMatch && req.method === 'POST') {
      const pgId = decodeURIComponent(pgObjectsMatch[1]);
      const body = await readBody(req);
      const bucket = String(body.bucket || '').trim();
      const name = String(body.name || '').trim();
      const mimeType = String(body.mimeType || 'application/octet-stream');
      const dataBase64 = String(body.dataBase64 || '');
      if (!bucket || !name) return sendJson(res, 400, { error: 'bucket and file name are required' });
      const store = readStorageStore();
      const obj = {
        id: 'obj_' + crypto.randomBytes(6).toString('hex'),
        serviceId: pgId,
        bucket,
        name,
        mimeType,
        size: Number(body.size || Buffer.from(dataBase64, 'base64').length),
        dataBase64,
        createdAt: new Date().toISOString(),
      };
      store.objects.unshift(obj);
      writeStorageStore(store);
      const { dataBase64: _drop, ...meta } = obj;
      return sendJson(res, 201, { object: meta });
    }
    if (pgObjectsMatch && req.method === 'DELETE') {
      const pgId = decodeURIComponent(pgObjectsMatch[1]);
      const body = await readBody(req);
      const id = String(body.id || '').trim();
      const store = readStorageStore();
      store.objects = store.objects.filter((o) => !(o.serviceId === pgId && o.id === id));
      writeStorageStore(store);
      return sendJson(res, 200, { deleted: true });
    }

    const pgObjDownloadMatch = pathname.match(/^\/paas\/records\/postgres\/([^/]+)\/storage\/objects\/([^/]+)$/);
    if (pgObjDownloadMatch && req.method === 'GET') {
      const pgId = decodeURIComponent(pgObjDownloadMatch[1]);
      const objId = decodeURIComponent(pgObjDownloadMatch[2]);
      const store = readStorageStore();
      const obj = (store.objects || []).find((o) => o.serviceId === pgId && o.id === objId);
      if (!obj) return sendJson(res, 404, { error: 'Object not found' });
      const buf = Buffer.from(obj.dataBase64 || '', 'base64');
      res.writeHead(200, {
        'Content-Type': obj.mimeType || 'application/octet-stream',
        'Content-Disposition': `inline; filename="${obj.name.replace(/"/g, '')}"`,
        'Content-Length': buf.length,
      });
      return res.end(buf);
    }

    if (req.method === 'POST' && pathname === '/paas/static-sites') {
      const pState = await loadPlatformState();
      const body = await readBody(req);
      const planKey = String(body.plan || 'starter').toLowerCase();
      const planAmount = planKey === 'free'
        ? 0
        : planKey === 'pro'
          ? pState.pricing.prices.webPro
          : planKey === 'standard'
            ? pState.pricing.prices.webStandard
            : pState.pricing.prices.webStarter;
      const gate = await requirePaidOrAdmin(req, res, { action: `web_${planKey}`, amountUsd: planAmount });
      if (!gate.allowed) return;
      const rawName = (body.name || '').trim();
      const safeSlug = rawName.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!safeSlug) return sendJson(res, 400, { error: 'Valid static site name is required' });

      const repoInput = (body.repoUrl || body.repo || '').trim();
      if (!repoInput) return sendJson(res, 400, { error: 'A Git repository is required' });
      const gitUrl = repoInput.startsWith('http')
        ? (repoInput.endsWith('.git') ? repoInput : `${repoInput.replace(/\/+$/, '')}.git`)
        : `https://github.com/${parseRepoSlug(repoInput) || repoInput}.git`;

      const projects = await dokploy('/api/project.all');
      const targetProj = (projects || []).find((p) => p.projectId === body.projectId) || (projects || []).find((p) => p.name.toLowerCase() === 'iecloudbase') || projects?.[0];
      const envId = targetProj?.environments?.[0]?.environmentId;
      if (!envId) return sendJson(res, 400, { error: 'No project environment found' });

      const branch = (body.branch || 'main').trim();
      const rootDir = (body.rootDirectory || '').trim();
      const buildPath = rootDir ? (rootDir.startsWith('/') ? rootDir : `/${rootDir}`) : '/';
      const buildCmd = (body.buildCommand || '').trim();
      const publishDir = (body.publishDirectory || '').trim() || (buildCmd ? 'dist' : '.');
      const includedPaths = Array.isArray(body.includedPaths) ? body.includedPaths.filter(Boolean) : [];

      // 1. Create Dokploy application (optionally pinned to a Remote Server region)
      const created = await dokploy('/api/application.create', {
        method: 'POST',
        body: JSON.stringify({
          name: rawName,
          appName: safeSlug,
          environmentId: envId,
          ...(body.serverId ? { serverId: body.serverId } : {}),
        }),
      });
      const applicationId = created.applicationId;

      // 2. Configure Git repository, branch, root directory, and watch paths
      await dokploy('/api/application.saveGitProvider', {
        method: 'POST',
        body: JSON.stringify({
          applicationId,
          customGitUrl: gitUrl,
          customGitBranch: branch,
          customGitBuildPath: buildPath,
          watchPaths: includedPaths.length > 0 ? includedPaths : null,
        }),
      });

      // 3. Configure static / nixpacks build with publishDirectory + SPA routing
      await dokploy('/api/application.saveBuildType', {
        method: 'POST',
        body: JSON.stringify({
          applicationId,
          buildType: buildCmd ? 'nixpacks' : 'static',
          dockerfile: null,
          dockerContextPath: null,
          dockerBuildStage: null,
          herokuVersion: null,
          railpackVersion: null,
          publishDirectory: publishDir,
          isStaticSpa: true,
        }),
      });

      // 4. Configure Auto-Deploy setting
      try {
        await dokploy('/api/application.update', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            autoDeploy: body.autoDeploy !== false,
          }),
        });
      } catch {}

      // 5. Save Environment Variables (plus NIXPACKS_BUILD_CMD if custom buildCommand given)
      const envLines = [];
      if (Array.isArray(body.env)) {
        for (const item of body.env) {
          if (item?.key && item.key.trim()) envLines.push(`${item.key.trim()}=${item.value ?? ''}`);
        }
      } else if (body.env && typeof body.env === 'object') {
        for (const [k, v] of Object.entries(body.env)) {
          if (k && k.trim()) envLines.push(`${k.trim()}=${v ?? ''}`);
        }
      }
      if (buildCmd && !envLines.some((l) => l.startsWith('NIXPACKS_BUILD_CMD='))) {
        envLines.push(`NIXPACKS_BUILD_CMD=${buildCmd}`);
      }
      if (envLines.length > 0) {
        await dokploy('/api/application.saveEnvironment', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            env: envLines.join('\n'),
            buildArgs: null,
            buildSecrets: null,
            createEnvFile: true,
          }),
        });
      }

      // 6. Attach automatic HTTPS domain (<slug>.apps.iecloudbase.com)
      const host = `${safeSlug}.${DOKPLOY_APPS_DOMAIN}`;
      await dokploy('/api/domain.create', {
        method: 'POST',
        body: JSON.stringify({
          applicationId,
          host,
          port: 80,
          https: true,
          certificateType: 'letsencrypt',
          domainType: 'application',
        }),
      });

      // Enforce hard Docker CPU/RAM limits per plan for non-admin users
      if (gate.user && !gate.isAdmin) {
        const planLimits = {
          free: { memoryLimit: String(512 * 1024 * 1024), cpuLimit: String(Math.round(0.1 * 1e9)) },
          starter: { memoryLimit: String(512 * 1024 * 1024), cpuLimit: String(Math.round(0.5 * 1e9)) },
          standard: { memoryLimit: String(2048 * 1024 * 1024), cpuLimit: String(Math.round(1.0 * 1e9)) },
          pro: { memoryLimit: String(4096 * 1024 * 1024), cpuLimit: String(Math.round(2.0 * 1e9)) },
        };
        const lim = planLimits[planKey] || planLimits.starter;
        try {
          await dokploy('/api/application.update', {
            method: 'POST',
            body: JSON.stringify({ applicationId, memoryLimit: lim.memoryLimit, cpuLimit: lim.cpuLimit }),
          });
        } catch {}
      }

      // 7. Trigger deployment
      await dokploy('/api/application.deploy', {
        method: 'POST',
        body: JSON.stringify({ applicationId }),
      });

      await recordResourceOwnership('services', applicationId, gate.user, {
        name: rawName,
        plan: planKey,
        amountUsd: planAmount,
        paymentRef: gate.payment?.reference,
      });

      return sendJson(res, 201, {
        site: {
          id: applicationId,
          name: rawName,
          url: `https://${host}`,
          branch,
          publishDirectory: publishDir,
        },
      });
    }

    const REG_CREDS_PATH = path.join(__dirname, '.registry-creds.json');
    const REGISTRY_URLS = {
      github: 'ghcr.io',
      gitlab: 'registry.gitlab.com',
      docker: 'docker.io',
      'google-artifact': 'gcr.io',
      'aws-ecr': 'amazonaws.com',
    };
    const readRegCreds = () => {
      try { return fs.existsSync(REG_CREDS_PATH) ? JSON.parse(fs.readFileSync(REG_CREDS_PATH, 'utf-8')) : []; } catch { return []; }
    };
    const writeRegCreds = (arr) => fs.writeFileSync(REG_CREDS_PATH, JSON.stringify(arr, null, 2), 'utf-8');

    if (req.method === 'GET' && pathname === '/paas/registry-credentials') {
      const list = readRegCreds().map((c) => ({
        id: c.id,
        name: c.name,
        registry: c.registry,
        registryLabel: c.registryLabel,
        registryUrl: c.registryUrl,
        username: c.username,
        createdAt: c.createdAt,
      }));
      return sendJson(res, 200, { credentials: list });
    }

    if (req.method === 'POST' && pathname === '/paas/registry-credentials') {
      const body = await readBody(req);
      const name = (body.name || '').trim();
      const registry = (body.registry || '').trim().toLowerCase();
      const username = (body.username || '').trim();
      const token = (body.token || '').trim();
      if (!name || !registry || !username || !token) {
        return sendJson(res, 400, { error: 'Name, Registry, Username, and Personal Access Token are required' });
      }
      const labels = {
        github: 'GitHub',
        gitlab: 'GitLab',
        docker: 'Docker',
        'google-artifact': 'Google Artifact',
        'aws-ecr': 'AWS ECR',
      };
      const entry = {
        id: 'reg_' + Math.random().toString(36).slice(2, 11),
        name,
        registry,
        registryLabel: labels[registry] || registry,
        registryUrl: (body.registryUrl || '').trim() || REGISTRY_URLS[registry] || null,
        username,
        token,
        createdAt: new Date().toISOString(),
      };
      const all = readRegCreds();
      all.push(entry);
      writeRegCreds(all);
      return sendJson(res, 201, {
        credential: {
          id: entry.id,
          name: entry.name,
          registry: entry.registry,
          registryLabel: entry.registryLabel,
          registryUrl: entry.registryUrl,
          username: entry.username,
          createdAt: entry.createdAt,
        },
      });
    }

    const regCredDel = pathname.match(/^\/paas\/registry-credentials\/([^/]+)$/);
    if (regCredDel && req.method === 'DELETE') {
      const id = decodeURIComponent(regCredDel[1]);
      writeRegCreds(readRegCreds().filter((c) => c.id !== id));
      return sendJson(res, 200, { deleted: true });
    }

    if (req.method === 'GET' && pathname === '/paas/regions') {
      let remoteServers = [];
      try {
        const srvs = await dokploy('/api/server.all');
        if (Array.isArray(srvs)) remoteServers = srvs;
      } catch {}
      const regions = [
        { id: 'eu-north-1', label: 'Stockholm', location: 'EU North', serverId: null, active: true },
        ...remoteServers.map((s) => ({
          id: s.serverId,
          label: s.name || s.ipAddress,
          location: s.description || s.ipAddress || 'Remote Server',
          serverId: s.serverId,
          active: true,
        })),
        { id: 'eu-central-1', label: 'Frankfurt', location: 'EU Central', serverId: null, active: false },
        { id: 'us-east-2', label: 'Ohio', location: 'US East', serverId: null, active: false },
        { id: 'us-west-2', label: 'Oregon', location: 'US West', serverId: null, active: false },
        { id: 'ap-southeast-1', label: 'Singapore', location: 'Southeast Asia', serverId: null, active: false },
        { id: 'us-east-1', label: 'Virginia', location: 'US East', serverId: null, active: false },
      ];
      return sendJson(res, 200, { regions });
    }

    if (req.method === 'POST' && pathname === '/paas/web-services') {
      const pState = await loadPlatformState();
      const body = await readBody(req);
      const planKey = String(body.plan || 'starter').toLowerCase();
      const diskCost = body.disk && body.disk.sizeGB ? Number(body.disk.sizeGB) * (pState.pricing.prices.diskPerGb ?? 0.25) : 0;
      const planAmount = (planKey === 'free'
        ? 0
        : planKey === 'pro'
          ? pState.pricing.prices.webPro
          : planKey === 'standard'
            ? pState.pricing.prices.webStandard
            : pState.pricing.prices.webStarter) + diskCost;
      const gate = await requirePaidOrAdmin(req, res, { action: `web_${planKey}`, amountUsd: planAmount });
      if (!gate.allowed) return;
      const rawName = (body.name || '').trim();
      const safeSlug = rawName.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!safeSlug) return sendJson(res, 400, { error: 'Valid web service name is required' });

      const projects = await dokploy('/api/project.all');
      const targetProj = (projects || []).find((p) => p.projectId === body.projectId) || (projects || []).find((p) => p.name.toLowerCase() === 'iecloudbase') || projects?.[0];
      const envId = targetProj?.environments?.[0]?.environmentId;
      if (!envId) return sendJson(res, 400, { error: 'No project environment found' });

      const sourceMode = (body.sourceMode || 'git').toLowerCase(); // 'git' | 'image'
      const language = (body.language || 'Node').trim();
      const branch = (body.branch || 'main').trim();
      const rootDir = (body.rootDirectory || '').trim();
      const buildPath = rootDir ? (rootDir.startsWith('/') ? rootDir : `/${rootDir}`) : '/';
      const buildCmd = (body.buildCommand || '').trim();
      const startCmd = (body.startCommand || '').trim();
      const includedPaths = Array.isArray(body.includedPaths) ? body.includedPaths.filter(Boolean) : [];

      // 1. Create Dokploy application (optionally pinned to a Remote Server region)
      const created = await dokploy('/api/application.create', {
        method: 'POST',
        body: JSON.stringify({
          name: rawName,
          appName: safeSlug,
          environmentId: envId,
          ...(body.serverId ? { serverId: body.serverId } : {}),
        }),
      });
      const applicationId = created.applicationId;

      // 2. Configure Source (Existing Image OR Git Repo)
      if (sourceMode === 'image') {
        const dockerImage = (body.imageUrl || '').trim();
        if (!dockerImage) return sendJson(res, 400, { error: 'Docker Image URL is required' });
        let regUser = body.registryUser || null;
        let regPass = body.registryPass || null;
        let regUrl = body.registryUrl || null;
        if (body.credentialId) {
          const saved = readRegCreds().find((c) => c.id === body.credentialId);
          if (saved) {
            regUser = saved.username;
            regPass = saved.token;
            regUrl = saved.registryUrl || null;
          }
        }
        await dokploy('/api/application.saveDockerProvider', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            dockerImage,
            username: regUser,
            password: regPass,
            registryUrl: regUrl,
          }),
        });
      } else {
        const repoInput = (body.repoUrl || body.repo || '').trim();
        if (!repoInput) return sendJson(res, 400, { error: 'A Git repository is required' });
        const gitUrl = repoInput.startsWith('http')
          ? (repoInput.endsWith('.git') ? repoInput : `${repoInput.replace(/\/+$/, '')}.git`)
          : `https://github.com/${parseRepoSlug(repoInput) || repoInput}.git`;

        await dokploy('/api/application.saveGitProvider', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            customGitUrl: gitUrl,
            customGitBranch: branch,
            customGitBuildPath: buildPath,
            watchPaths: includedPaths.length > 0 ? includedPaths : null,
          }),
        });

        if (language.toLowerCase() === 'docker') {
          await dokploy('/api/application.saveBuildType', {
            method: 'POST',
            body: JSON.stringify({
              applicationId,
              buildType: 'dockerfile',
              dockerfile: (body.dockerfilePath || './Dockerfile').trim(),
              dockerContextPath: rootDir || '.',
              dockerBuildStage: '',
              herokuVersion: null,
              railpackVersion: null,
            }),
          });
        } else {
          await dokploy('/api/application.saveBuildType', {
            method: 'POST',
            body: JSON.stringify({
              applicationId,
              buildType: 'nixpacks',
              dockerfile: null,
              dockerContextPath: null,
              dockerBuildStage: null,
              herokuVersion: null,
              railpackVersion: null,
            }),
          });
        }
      }

      // 3. Auto-deploy & optional command
      try {
        await dokploy('/api/application.update', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            autoDeploy: body.autoDeploy !== false,
            ...(startCmd && sourceMode === 'image' ? { command: startCmd } : {}),
          }),
        });
      } catch {}

      // 4. Environment variables & container port
      const envLines = [];
      let port = parseInt(body.containerPort || (sourceMode === 'image' ? '80' : '3000'), 10);
      if (Number.isNaN(port) || port <= 0) port = 3000;
      let hasPortEnv = false;

      if (Array.isArray(body.env)) {
        for (const item of body.env) {
          if (item?.key && item.key.trim()) {
            const k = item.key.trim();
            const v = String(item.value ?? '');
            if (k.toUpperCase() === 'PORT') {
              hasPortEnv = true;
              const p = parseInt(v, 10);
              if (!Number.isNaN(p) && p > 0) port = p;
            }
            envLines.push(`${k}=${v}`);
          }
        }
      }
      if (!hasPortEnv && sourceMode !== 'image') envLines.push(`PORT=${port}`);
      if (buildCmd && sourceMode !== 'image' && language.toLowerCase() !== 'docker' && !envLines.some((l) => l.startsWith('NIXPACKS_BUILD_CMD='))) {
        envLines.push(`NIXPACKS_BUILD_CMD=${buildCmd}`);
      }
      if (startCmd && sourceMode !== 'image' && language.toLowerCase() !== 'docker' && !envLines.some((l) => l.startsWith('NIXPACKS_START_CMD='))) {
        envLines.push(`NIXPACKS_START_CMD=${startCmd}`);
      }
      if (envLines.length > 0) {
        await dokploy('/api/application.saveEnvironment', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            env: envLines.join('\n'),
            buildArgs: null,
            buildSecrets: null,
            createEnvFile: true,
          }),
        });
      }

      // 4B. Mount Persistent Disk (Docker volume) if attached
      if (body.disk && body.disk.mountPath && body.disk.mountPath.trim() && body.disk.mountPath.trim() !== '/') {
        try {
          await dokploy('/api/mounts.create', {
            method: 'POST',
            body: JSON.stringify({
              type: 'volume',
              volumeName: `${safeSlug}-disk`,
              mountPath: body.disk.mountPath.trim(),
              serviceType: 'application',
              serviceId: applicationId,
            }),
          });
        } catch {}
      }

      // 4C. Mount Secret Files at /etc/secrets/<filename>
      if (Array.isArray(body.secretFiles)) {
        for (const sf of body.secretFiles) {
          if (!sf?.name || !sf.name.trim()) continue;
          try {
            await dokploy('/api/mounts.create', {
              method: 'POST',
              body: JSON.stringify({
                type: 'file',
                mountPath: '/etc/secrets',
                filePath: sf.name.trim(),
                content: String(sf.content ?? ''),
                serviceType: 'application',
                serviceId: applicationId,
              }),
            });
          } catch {}
        }
      }

      // 5. Attach automatic HTTPS domain (<slug>.apps.iecloudbase.com)
      const isPrivate = (body.serviceKind || 'web') === 'private';
      const host = `${safeSlug}.${DOKPLOY_APPS_DOMAIN}`;
      await dokploy('/api/domain.create', {
        method: 'POST',
        body: JSON.stringify({
          applicationId,
          host,
          port,
          https: true,
          certificateType: 'letsencrypt',
          domainType: 'application',
        }),
      });

      // Enforce hard Docker CPU/RAM limits per plan for non-admin users
      if (gate.user && !gate.isAdmin) {
        const planLimits = {
          free: { memoryLimit: String(512 * 1024 * 1024), cpuLimit: String(Math.round(0.1 * 1e9)) },
          starter: { memoryLimit: String(512 * 1024 * 1024), cpuLimit: String(Math.round(0.5 * 1e9)) },
          standard: { memoryLimit: String(2048 * 1024 * 1024), cpuLimit: String(Math.round(1.0 * 1e9)) },
          pro: { memoryLimit: String(4096 * 1024 * 1024), cpuLimit: String(Math.round(2.0 * 1e9)) },
        };
        const lim = planLimits[planKey] || planLimits.starter;
        try {
          await dokploy('/api/application.update', {
            method: 'POST',
            body: JSON.stringify({ applicationId, memoryLimit: lim.memoryLimit, cpuLimit: lim.cpuLimit }),
          });
        } catch {}
      }

      // 6. Trigger deployment
      await dokploy('/api/application.deploy', {
        method: 'POST',
        body: JSON.stringify({ applicationId }),
      });

      await recordResourceOwnership('services', applicationId, gate.user, {
        name: rawName,
        plan: planKey,
        amountUsd: planAmount,
        paymentRef: gate.payment?.reference,
      });

      return sendJson(res, 201, {
        service: {
          id: applicationId,
          name: rawName,
          url: `https://${host}`,
          port,
          sourceMode,
          serviceKind: isPrivate ? 'private' : 'web',
          requiresLock: isPrivate,
        },
      });
    }

    const paasPrivLock = pathname.match(/^\/paas\/services\/private\/([^/]+)\/lock$/);
    if (paasPrivLock && req.method === 'POST') {
      const applicationId = decodeURIComponent(paasPrivLock[1]);
      const body = await readBody(req);
      const username = (body.username || 'admin').trim();
      const password = String(body.password || '');
      if (password.length < 4) {
        return sendJson(res, 400, { error: 'Password must be at least 4 characters' });
      }
      // 1. Store scrypt-hashed lock record locally
      const { salt, hash } = hashLockPassword(password);
      const locks = readPrivateLocks();
      locks[applicationId] = {
        locked: true,
        username,
        salt,
        hash,
        lockedAt: new Date().toISOString(),
      };
      writePrivateLocks(locks);

      // 2. Configure Traefik dynamic router to route through iecloudbase-auth-gate:8099 (HTML Authorization Password Gate)
      const one = await dokploy(`/api/application.one?applicationId=${encodeURIComponent(applicationId)}`);
      const appName = one.appName;
      const dom = (one.domains || [])[0];
      const host = dom?.host || `${(appName || one.name).toLowerCase().replace(/[^a-z0-9-]/g, '-')}.${DOKPLOY_APPS_DOMAIN}`;
      const port = dom?.port || 3000;
      const keyNum = dom?.uniqueConfigKey || 1;
      const mwName = `ie-gate-${appName}`;
      const traefikYaml = [
        'http:',
        '  middlewares:',
        `    ${mwName}:`,
        '      headers:',
        '        customRequestHeaders:',
        `          X-IE-Target: "http://${appName}:${port}"`,
        `          X-IE-Name: "${(one.name || appName).replace(/"/g, '')}"`,
        `          X-IE-Salt: "${salt}"`,
        `          X-IE-Hash: "${hash}"`,
        '  routers:',
        `    ${appName}-router-${keyNum}:`,
        `      rule: Host(\`${host}\`)`,
        `      service: ${appName}-service-${keyNum}`,
        '      middlewares:',
        '        - redirect-to-https',
        `        - ${mwName}`,
        '      entryPoints:',
        '        - web',
        `    ${appName}-router-websecure-${keyNum}:`,
        `      rule: Host(\`${host}\`)`,
        `      service: ${appName}-service-${keyNum}`,
        '      middlewares:',
        `        - ${mwName}`,
        '      entryPoints:',
        '        - websecure',
        '      tls:',
        '        certResolver: letsencrypt',
        '  services:',
        `    ${appName}-service-${keyNum}:`,
        '      loadBalancer:',
        '        servers:',
        '          - url: http://iecloudbase-auth-gate:8099',
        '        passHostHeader: true',
        '',
      ].join('\n');
      await dokploy('/api/application.updateTraefikConfig', {
        method: 'POST',
        body: JSON.stringify({ applicationId, traefikConfig: traefikYaml }),
      });

      return sendJson(res, 200, { locked: true, applicationId, username });
    }

    const paasPrivUnlock = pathname.match(/^\/paas\/services\/private\/([^/]+)\/unlock$/);
    if (paasPrivUnlock && req.method === 'POST') {
      const applicationId = decodeURIComponent(paasPrivUnlock[1]);
      const body = await readBody(req);
      const password = String(body.password || '');
      const locks = readPrivateLocks();
      const rec = locks[applicationId];
      if (!rec || !rec.locked) return sendJson(res, 200, { unlocked: true });
      if (!verifyLockPassword(password, rec.salt, rec.hash)) {
        return sendJson(res, 401, { error: 'Incorrect password. Access denied.' });
      }
      return sendJson(res, 200, { unlocked: true, username: rec.username });
    }

    if (req.method === 'GET' && pathname === '/paas/apps') {
      const projects = await dokploy('/api/project.all');
      const apps = [];
      for (const proj of projects || []) {
        for (const env of proj.environments || []) {
          for (const app of env.applications || []) {
            let domainUrl = `https://${(app.appName || app.name).toLowerCase().replace(/[^a-z0-9-]/g, '-')}.${DOKPLOY_APPS_DOMAIN}`;
            let port = 80;
            try {
              const doms = await dokploy(`/api/domain.byApplicationId?applicationId=${encodeURIComponent(app.applicationId)}`);
              if (Array.isArray(doms) && doms.length > 0) {
                const d = doms[0];
                domainUrl = `${d.https ? 'https' : 'http'}://${d.host}`;
                port = d.port || 80;
              }
            } catch {}
            apps.push({
              id: app.applicationId,
              name: app.name,
              project: proj.name,
              url: domainUrl,
              source: app.sourceType || 'docker',
              image: app.dockerImage || app.customGitUrl || '',
              containerPort: port,
              status: app.applicationStatus || 'idle',
            });
          }
          for (const cmp of env.compose || []) {
            apps.push({
              id: cmp.composeId,
              name: cmp.name,
              project: proj.name,
              url: `https://${(cmp.appName || cmp.name).toLowerCase().replace(/[^a-z0-9-]/g, '-')}.${DOKPLOY_APPS_DOMAIN}`,
              source: 'blueprint',
              image: 'Compose Blueprint',
              containerPort: 80,
              status: cmp.composeStatus || 'idle',
            });
          }
        }
      }
      return sendJson(res, 200, { apps });
    }

    if (req.method === 'POST' && pathname === '/paas/apps') {
      const body = await readBody(req);
      const rawName = (body.name || '').trim();
      const safeSlug = rawName.toLowerCase().replace(/[^a-z0-9-]/g, '');
      if (!safeSlug) return sendJson(res, 400, { error: 'Valid service name is required' });

      const projects = await dokploy('/api/project.all');
      const targetProj = (projects || []).find((p) => p.projectId === body.projectId) || (projects || []).find((p) => p.name.toLowerCase() === 'iecloudbase') || projects?.[0];
      const envId = targetProj?.environments?.[0]?.environmentId;
      if (!envId) return sendJson(res, 400, { error: 'No Dokploy project/environment found' });

      const containerPort = parseInt(body.containerPort || '80', 10);
      const host = `${safeSlug}.${DOKPLOY_APPS_DOMAIN}`;

      if (body.source === 'blueprint') {
        const cmp = await dokploy('/api/compose.create', {
          method: 'POST',
          body: JSON.stringify({
            name: rawName,
            appName: safeSlug,
            environmentId: envId,
            composeType: 'docker-compose',
          }),
        });
        if (body.blueprintYaml) {
          await dokploy('/api/compose.update', {
            method: 'POST',
            body: JSON.stringify({ composeId: cmp.composeId, composeFile: body.blueprintYaml }),
          });
        }
        await dokploy('/api/compose.deploy', {
          method: 'POST',
          body: JSON.stringify({ composeId: cmp.composeId }),
        });
        return sendJson(res, 201, { app: { id: cmp.composeId, name: rawName, url: `https://${host}` } });
      }

      // 1. Create Dokploy application (optionally pinned to a Remote Server region)
      const created = await dokploy('/api/application.create', {
        method: 'POST',
        body: JSON.stringify({
          name: rawName,
          appName: safeSlug,
          environmentId: envId,
          ...(body.serverId ? { serverId: body.serverId } : {}),
        }),
      });
      const applicationId = created.applicationId;

      // 2. Configure source (Docker Image or Git Repo)
      if (body.source === 'git') {
        await dokploy('/api/application.saveGitProvider', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            customGitUrl: body.repoUrl,
            customGitBranch: body.branch || 'main',
            customGitBuildPath: '/',
            watchPaths: null,
          }),
        });
      } else {
        await dokploy('/api/application.saveDockerProvider', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            dockerImage: body.image || 'nginxdemos/hello',
            username: body.registryUser || null,
            password: body.registryPass || null,
            registryUrl: body.registryUrl || null,
          }),
        });
      }

      // 3. Save environment variables if provided
      const envEntries = Object.entries(body.env || {});
      if (envEntries.length > 0) {
        const envText = envEntries.map(([k, v]) => `${k}=${v}`).join('\n');
        await dokploy('/api/application.saveEnvironment', {
          method: 'POST',
          body: JSON.stringify({
            applicationId,
            env: envText,
            buildArgs: null,
            buildSecrets: null,
            createEnvFile: true,
          }),
        });
      }

      // 4. Create automatic HTTPS domain (<slug>.apps.iecloudbase.com)
      await dokploy('/api/domain.create', {
        method: 'POST',
        body: JSON.stringify({
          applicationId,
          host,
          port: containerPort,
          https: true,
          certificateType: 'letsencrypt',
          domainType: 'application',
        }),
      });

      // 5. Trigger deployment
      await dokploy('/api/application.deploy', {
        method: 'POST',
        body: JSON.stringify({ applicationId }),
      });

      return sendJson(res, 201, { app: { id: applicationId, name: rawName, url: `https://${host}` } });
    }

    const paasRedeployMatch = pathname.match(/^\/paas\/apps\/([^/]+)\/redeploy$/);
    if (paasRedeployMatch && req.method === 'POST') {
      const id = decodeURIComponent(paasRedeployMatch[1]);
      await dokploy('/api/application.deploy', { method: 'POST', body: JSON.stringify({ applicationId: id }) });
      return sendJson(res, 200, { deployed: true });
    }

    const paasDelMatch = pathname.match(/^\/paas\/apps\/([^/]+)$/);
    if (paasDelMatch && req.method === 'DELETE') {
      const id = decodeURIComponent(paasDelMatch[1]);
      await dokploy('/api/application.delete', { method: 'POST', body: JSON.stringify({ applicationId: id }) });
      return sendJson(res, 200, { deleted: true });
    }

    if (tryServeStatic(req, res, pathname)) return;
    sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    sendJson(res, e.status || 500, { error: e.message, details: e.data || null });
  }
});

const { Pool } = pg;
const DATABASE_URL = process.env.DATABASE_URL || '';
let dbPool = null;
if (DATABASE_URL) {
  dbPool = new Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes('sslmode=require') ? { rejectUnauthorized: false } : false,
  });
  dbPool.query(
    'CREATE TABLE IF NOT EXISTS iecloudbase_kv (key TEXT PRIMARY KEY, value JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())'
  ).then(() => {
    console.log('Connected to PostgreSQL database (iecloudbase_kv ready)');
  }).catch((err) => {
    console.error('PostgreSQL init warning:', err.message);
  });
}

const DIST_DIR = fs.existsSync(path.resolve(__dirname, '../playground/src/dist'))
  ? path.resolve(__dirname, '../playground/src/dist')
  : path.resolve(__dirname, '../playground/dist');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function tryServeStatic(req, res, pathname) {
  if (req.method !== 'GET' || !fs.existsSync(DIST_DIR)) return false;
  const apiPrefixes = ['/healthz', '/reseller/', '/mail/', '/webmail/', '/paas/', '/sandbox-proxy'];
  if (apiPrefixes.some((p) => pathname === p || pathname.startsWith(p))) return false;
  let relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let filePath = path.join(DIST_DIR, relPath);
  if (!filePath.startsWith(DIST_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }
  if (!fs.existsSync(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

server.listen(PORT, () => {
  console.log(`ieCloudBase Reseller API (${API_BASE}) listening on http://localhost:${PORT}`);
  const store = readGroupMailStore();
  for (const grp of store.groups || []) {
    syncGroupSieveInStalwart(grp);
  }
});
