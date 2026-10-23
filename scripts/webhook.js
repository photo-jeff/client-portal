// ============================================================
// VSCO → Zoho Webhook Listener
// Jeff Oliver Photography
//
// Receives booking notifications from VSCO (via Quick Response
// email → Zapier or direct), parses and cleans the contact
// data, then creates/updates the customer in Zoho Books.
//
// Runs as a separate process alongside the MCP server.
// Exposed to the internet via Cloudflare Tunnel.
//
// START:   node /Users/jeff/mcp-workspace/webhook.js
// PORT:    3456 (configurable via WEBHOOK_PORT env var)
//
// ZOHO AUTH: Generate an API key in Zoho Books:
//   Settings → Developer Space → Self Client → Generate Token
//   Set as env var ZOHO_API_KEY or add to .env file
// ============================================================

import http from 'http';
import { URL } from 'url';
import { readFileSync, writeFileSync, existsSync, watch } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dir      = dirname(__filename);

// ─── PRE-WED PROXY CONFIG ─────────────────────────────────────────────────────
const VSCO_API_KEY_PW  = process.env.VSCO_API_KEY || '5a2ef52b-5a26-d3da-defa-dee9ce12-95e2da252851';
const VSCO_API_PW      = 'https://workspace.vsco.co/api/v2';
const VSCO_WS_PW       = 'https://workspace.vsco.co/webservice';
const COOKIES_FILE_PW  = join(__dir, 'vsco-prewed', 'cookies.json');
const CACHE_FILE_PW    = join(__dir, 'vsco-prewed', 'job-cache.json');
const MCP_CACHE_FILE_PW = join(__dir, 'vsco-cache.json');
const CACHE_TTL_MS_PW  = 24 * 60 * 60 * 1000;

// ULID → numeric field ID (from webservice payload inspection)
const FIELD_NUMERIC_IDS_PW = {
  '01dy25qdz8pf7gsxrp69yxqa07': '529653',  // Wedding Venue
  '01efyfhwc0rchp1fkdh8af4cfg': '603180',  // Engagement Session
  '01dy5kp0pg6f44va4wpp4dv90r': '530586',  // Collection
};
const ENGAGEMENT_ULID_PW    = '01efyfhwc0rchp1fkdh8af4cfg';
const ELIGIBLE_COLS_PW      = ['Album Collection', 'Album + Frame Collection'];

let pwCache = { jobs: [], loadedAt: 0 };

// ------------------------------------------------------------
// CONFIGURATION
// ------------------------------------------------------------
const PORT               = process.env.WEBHOOK_PORT       || 3456;
const ZOHO_ORG           = '20063085751';
const ZOHO_BASE          = 'https://www.zohoapis.eu/books/v3';
const ZOHO_AUTH_BASE     = 'https://accounts.zoho.eu/oauth/v2';
const ZOHO_CLIENT_ID     = process.env.ZOHO_CLIENT_ID      || '';
const ZOHO_CLIENT_SECRET = process.env.ZOHO_CLIENT_SECRET  || '';
const ZOHO_REFRESH_TOKEN = process.env.ZOHO_REFRESH_TOKEN  || '';
const WEBHOOK_SECRET     = process.env.WEBHOOK_SECRET      || '';
const PORTAL_SECRET      = process.env.PORTAL_WEBHOOK_SECRET || '';
const PORTAL_BASE        = 'https://portal.jeffoliverphotography.com';
const SUPABASE_URL       = 'https://yuclctdwlhffqetdkdkw.supabase.co';
const SUPABASE_KEY       = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

// In-memory access token cache
let cachedAccessToken = '';
let tokenExpiresAt    = 0;

// ─── PRE-WED FUNCTIONS ────────────────────────────────────────────────────────

function pwLoadCookies() {
  try { return JSON.parse(readFileSync(COOKIES_FILE_PW, 'utf8')).cookies || ''; }
  catch (e) { console.error('cookies.json missing:', e.message); return ''; }
}

async function pwAPI(path) {
  const res  = await fetch(`${VSCO_API_PW}${path}`, {
    headers: { 'X-API-KEY': VSCO_API_KEY_PW, 'Accept': 'application/json' },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`API ${path} → ${res.status}`);
  return JSON.parse(text);
}

async function pwDelay(ms) { return new Promise(r => setTimeout(r, ms)); }

async function pwAPIRetry(path, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const res  = await fetch(`${VSCO_API_PW}${path}`, {
        headers: { 'X-API-KEY': VSCO_API_KEY_PW, 'Accept': 'application/json' },
      });
      if (res.status === 429) {
        console.log(`  Rate limited on ${path} — waiting 5s...`);
        await pwDelay(5000);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`API ${path} → ${res.status}`);
      return JSON.parse(text);
    } catch (e) {
      if (i === retries - 1) throw e;
      await pwDelay(2000);
    }
  }
}

async function pwBuildCache() {
  console.log('Building Pre-Wed cache from MCP job cache...');
  const today   = new Date().toISOString().split('T')[0];
  const cookies = pwLoadCookies();

  // Read from the MCP server's existing cache
  let allJobs = [];
  try {
    const raw  = readFileSync(MCP_CACHE_FILE_PW, 'utf8');
    const data = JSON.parse(raw);
    allJobs    = data.jobs || [];
    console.log(`Read ${allJobs.length} jobs from MCP cache`);
  } catch (e) {
    console.error('Failed to read MCP cache:', e.message);
    return [];
  }

  // Filter to eligible jobs
  const eligible = allJobs.filter(j => {
    if (j.stage !== 'booked' || j.jobTypeName !== 'Wedding Photography') return false;
    if ((j.eventDate || '') <= today) return false;
    const col = (j.customFields || []).find(f => f.fieldId === '01dy5kp0pg6f44va4wpp4dv90r')?.value || '';
    if (!ELIGIBLE_COLS_PW.includes(col)) return false;
    const href = j.links?.self?.managerHref || '';
    const numId = href.split('/').pop();
    if (!numId || !/^\d+$/.test(numId)) return false;
    return true;
  });
  console.log(`Found ${eligible.length} eligible future weddings — fetching contacts & field IDs...`);

  const jobs = [];
  for (const job of eligible) {
    const managerHref  = job.links?.self?.managerHref || '';
    const numericJobId = managerHref.split('/').pop();
    const colField     = (job.customFields || []).find(f => f.fieldId === '01dy5kp0pg6f44va4wpp4dv90r');
    const engField     = (job.customFields || []).find(f => f.fieldId === ENGAGEMENT_ULID_PW);

    const fieldInst = (job.customFields || [])
      .filter(f => FIELD_NUMERIC_IDS_PW[f.fieldId])
      .map(f => ({
        numericFieldId:    FIELD_NUMERIC_IDS_PW[f.fieldId],
        numericInstanceId: null,
        currentValue:      f.value,
      }));

    // 1. Fetch contact emails
    const emails = [], firstNames = [];
    try {
      const jc = await pwAPIRetry(`/job-contact?jobId=${job.id}`);
      for (const item of (jc?.items || [])) {
        const cHref = item.links?.contactId?.href || '';
        const cId   = cHref.split('/').pop();
        if (!cId) continue;
        try {
          const c = await pwAPIRetry(`/address-book/${cId}`);
          if (c?.email)     emails.push(c.email.toLowerCase());
          if (c?.firstName) firstNames.push(c.firstName.toLowerCase());
        } catch { /* skip */ }
        await pwDelay(500);
      }
    } catch { /* skip */ }

    // 2. Fetch numeric instance IDs from manager page
    try {
      const pageRes = await fetch(`https://workspace.vsco.co/jobs/view/${numericJobId}`, {
        headers: { 'Cookie': cookies, 'Accept': 'text/html' },
      });
      const html = await pageRes.text();
      const ids  = [...new Set([...html.matchAll(/CustomFieldValue\.(\d+)/g)].map(m => m[1]))];
      fieldInst.forEach((inst, i) => { inst.numericInstanceId = ids[i] || null; });
    } catch (e) {
      console.error(`  Could not fetch instance IDs for ${job.name}: ${e.message}`);
    }

    jobs.push({
      id: job.id, numericJobId, name: job.name || '',
      eventDate: job.eventDate, collection: colField?.value || '',
      engStatus: engField?.value || 'Not Yet Booked',
      fieldInstances: fieldInst, emails, firstNames,
    });

    const hasIds = fieldInst.every(f => f.numericInstanceId);
    console.log(`  ${job.name} (${job.eventDate}) — ${emails.join(', ') || 'NO EMAIL'} — IDs: ${hasIds ? '✅' : '⚠️ missing'}`);
    await pwDelay(500);
  }

  pwCache = { jobs, loadedAt: Date.now() };
  try {
    writeFileSync(CACHE_FILE_PW, JSON.stringify({ ...pwCache, loadedAt: new Date().toISOString() }, null, 2));
  } catch { /* ignore */ }
  console.log(`Pre-Wed cache: ${jobs.length} jobs cached`);
  return jobs;
}

async function pwEnsureCache() {
  if (Date.now() - pwCache.loadedAt > CACHE_TTL_MS_PW || !pwCache.jobs.length) await pwBuildCache();
}

async function pwFetchNumericInstanceIds(numericJobId) {
  const cookies = pwLoadCookies();
  const res     = await fetch(`https://workspace.vsco.co/jobs/view/${numericJobId}`, {
    headers: { 'Cookie': cookies, 'Accept': 'text/html' },
  });
  const html    = await res.text();
  return [...new Set([...html.matchAll(/CustomFieldValue\.(\d+)/g)].map(m => m[1]))];
}

async function pwFindJob(email, name) {
  await pwEnsureCache();
  if (email) {
    const m = pwCache.jobs.find(j => j.emails.includes(email));
    if (m) { console.log(`Email match: ${email} → "${m.name}"`); return m; }
    console.log(`No email match for ${email}`);
  }
  const parts = (name || '').trim().split(/\s+/);
  if (parts.length >= 2) {
    const first = parts[0].toLowerCase(), last = parts[parts.length - 1].toLowerCase();
    const hits  = pwCache.jobs.filter(j => { const jn = j.name.toLowerCase(); return jn.includes(first) && jn.includes(last); });
    if (hits.length === 1) { console.log(`Name match: "${name}" → "${hits[0].name}"`); return hits[0]; }
    if (hits.length > 1)   { console.error(`Ambiguous name match for "${name}"`); return null; }
  }
  console.log(`No match: email="${email}" name="${name}"`);
  return null;
}

async function pwProcessBooking(email, name, shootDate, newStatus) {
  const job = await pwFindJob(email, name);
  if (!job) return { matched: false, reason: 'No matching booked wedding found' };

  if (job.fieldInstances.some(f => !f.numericInstanceId)) {
    console.log(`⚠️  ${job.name} missing instance IDs — fetching from manager page...`);
    try {
      const cookies = pwLoadCookies();
      const pageRes = await fetch(`https://workspace.vsco.co/jobs/view/${job.numericJobId}`, {
        headers: { 'Cookie': cookies, 'Accept': 'text/html' },
      });
      const html = await pageRes.text();
      const ids  = [...new Set([...html.matchAll(/CustomFieldValue\.(\d+)/g)].map(m => m[1]))];
      job.fieldInstances.forEach((inst, i) => { inst.numericInstanceId = ids[i] || null; });
      try { writeFileSync(CACHE_FILE_PW, JSON.stringify({ ...pwCache, loadedAt: new Date().toISOString() }, null, 2)); } catch { /* ignore */ }
    } catch (e) {
      throw new Error(`Could not resolve instance IDs for ${job.name}: ${e.message}`);
    }
  }

  if (job.fieldInstances.some(f => !f.numericInstanceId))
    throw new Error(`Instance IDs still missing for job ${job.numericJobId} — check cookies`);

  const cookies = pwLoadCookies();
  const values  = job.fieldInstances.map(inst => ({
    id:    `CustomFieldValue.${inst.numericInstanceId}`,
    field: `CustomField.${inst.numericFieldId}`,
    value: inst.numericFieldId === '603180' ? newStatus : inst.currentValue,
  }));
  const payload = { context: `Job.${job.numericJobId}`, values };
  const body    = `ActionID=JSON=${encodeURIComponent(JSON.stringify(payload))}`;

  const wsRes = await fetch(`${VSCO_WS_PW}?Action=Settings/CustomField/SaveValues&ajax=1`, {
    method: 'POST',
    headers: {
      'Cookie': cookies, 'Content-Type': 'application/x-www-form-urlencoded',
      'Referer': `https://workspace.vsco.co/jobs/view/${job.numericJobId}`,
      'Origin': 'https://workspace.vsco.co',
    },
    body,
  });
  const wsText = await wsRes.text();
  if (!wsRes.ok) throw new Error(`Webservice ${wsRes.status}: ${wsText}`);
  let wsResult; try { wsResult = JSON.parse(wsText); } catch { wsResult = wsText; }
  if (wsResult?.status === 'error') throw new Error(`Webservice error: ${JSON.stringify(wsResult)}`);

  job.engStatus = newStatus;
  job.fieldInstances.forEach(f => { if (f.numericFieldId === '603180') f.currentValue = newStatus; });
  console.log(`✅ ${job.name} (Job.${job.numericJobId}) → "${newStatus}"`);
  return { matched: true, jobName: job.name, numericJobId: job.numericJobId, newStatus, shootDate };
}

// ── Supabase: write pre-wedding shoot date to client portal ──────────────────
// slug (from utm_content) is preferred over email for matching — more reliable.
async function writePrewedToSupabase(email, shootAt, rescheduleUrl, slug) {
  if (!email && !slug) return;
  try {
    const body = shootAt
      ? { prewedding_shoot_at: shootAt, prewedding_reschedule_url: rescheduleUrl }
      : { prewedding_shoot_at: null,    prewedding_reschedule_url: null };
    const filter = slug
      ? `portal_slug=eq.${encodeURIComponent(slug)}`
      : `email=eq.${encodeURIComponent(email)}`;
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/clients?${filter}`,
      {
        method:  'PATCH',
        headers: {
          'apikey':        SUPABASE_KEY,
          'Authorization': `Bearer ${SUPABASE_KEY}`,
          'Content-Type':  'application/json',
          'Prefer':        'return=minimal',
        },
        body: JSON.stringify(body),
      }
    );
    if (res.ok) {
      const matchedBy = slug ? `slug=${slug}` : `email=${email}`;
      console.log(`Supabase pre-wed updated for ${matchedBy}: ${shootAt ?? 'cleared'}`);
    } else {
      const text = await res.text();
      console.error(`Supabase pre-wed error ${res.status}: ${text}`);
    }
  } catch (err) {
    console.error(`Supabase pre-wed write failed: ${err.message}`);
  }
}

// Load Pre-Wed cache from disk on startup
if (existsSync(CACHE_FILE_PW)) {
  try {
    const saved = JSON.parse(readFileSync(CACHE_FILE_PW, 'utf8'));
    pwCache.jobs     = saved.jobs || [];
    pwCache.loadedAt = new Date(saved.loadedAt).getTime() || 0;
    console.log(`Pre-Wed: ${pwCache.jobs.length} jobs loaded from cache`);
  } catch { /* fresh build on first request */ }
}

// Watch MCP cache file — auto-rebuild Pre-Wed cache when MCP refreshes
let pwRebuildTimer = null;
if (existsSync(MCP_CACHE_FILE_PW)) {
  watch(MCP_CACHE_FILE_PW, () => {
    clearTimeout(pwRebuildTimer);
    pwRebuildTimer = setTimeout(() => {
      console.log('MCP cache updated — auto-rebuilding Pre-Wed cache...');
      pwBuildCache().catch(e => console.error('Auto Pre-Wed rebuild error:', e.message));
    }, 3000);
  });
  console.log('Watching MCP cache for changes → Pre-Wed cache will auto-rebuild');
}

// ------------------------------------------------------------
// ADDRESS PARSER
// ------------------------------------------------------------
function parseAddress(raw) {
  if (!raw || raw.trim() === '') {
    return { address: '', city: '', zip: '', country: 'United Kingdom' };
  }

  const str = raw.trim();
  const postcodeRe = /\b([A-Z]{1,2}\d{1,2}[A-Z]?\s*\d[A-Z]{2})\b/gi;
  const postcodes  = [...str.matchAll(postcodeRe)].map(m => m[1].trim().toUpperCase());
  const postcode   = postcodes[0] || '';
  let cleaned = str.replace(postcodeRe, '').replace(/^[\s,]+|[\s,]+$/g, '');
  const parts = cleaned.split(',').map(p => p.trim()).filter(Boolean);

  let address = '', city = '';
  if (parts.length === 0) {
    address = str;
  } else if (parts.length === 1) {
    address = parts[0];
  } else {
    city    = parts[parts.length - 1];
    address = parts.slice(0, parts.length - 1).join(', ');
  }

  return { address: address.trim(), city: city.trim(), zip: postcode, country: 'United Kingdom' };
}

// ------------------------------------------------------------
// PHONE CLEANER
// ------------------------------------------------------------
function cleanPhone(raw) {
  if (!raw) return '';
  return raw.replace(/\s*\[tel:[^\]]+\]/g, '').trim();
}

// ------------------------------------------------------------
// PORTAL HELPER — date and time normalisation
// ------------------------------------------------------------
function normaliseDate(raw) {
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) return raw.trim();
  const [d, m, y] = raw.split('/');
  if (!y) return null;
  return `${y}-${(m || '').padStart(2, '0')}-${(d || '').padStart(2, '0')}`;
}

function normaliseTime(raw) {
  if (!raw) return null;
  const mt = raw.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  if (!mt) return null;
  let h = parseInt(mt[1]);
  const ampm = (mt[3] || '').toLowerCase();
  if (ampm === 'pm' && h !== 12) h += 12;
  if (ampm === 'am' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${mt[2]}`;
}

// ------------------------------------------------------------
// VSCO ID LOOKUP
// Tries the MCP cache first (fast). If the job isn't there —
// e.g. a brand-new booking — falls back to the live VSCO API
// using the correct paginated endpoint (/job?limit=100&page=N).
// Returns both ULID and numeric ID.
// ------------------------------------------------------------
async function lookupVscoIds(jobId) {
  if (!jobId) return { ulid: null, numericId: null };

  const isUlid = /^01[0-9a-z]{24}$/.test(String(jobId).toLowerCase());

  function findInList(jobs) {
    if (isUlid) return jobs.find(j => j.id === jobId);
    return jobs.find(j => {
      const href = j.links?.self?.managerHref || '';
      return href.split('/').pop() === String(jobId);
    });
  }

  function extractIds(match) {
    const href      = match.links?.self?.managerHref || '';
    const numericId = href.split('/').pop();
    console.log(`VSCO lookup: ULID=${match.id}, numeric=${numericId}`);
    return { ulid: match.id, numericId };
  }

  // 1. Try cache first
  try {
    const raw  = readFileSync(MCP_CACHE_FILE_PW, 'utf8');
    const jobs = JSON.parse(raw).jobs || [];
    const match = findInList(jobs);
    if (match) return extractIds(match);
    console.log(`VSCO lookup: ${jobId} not in cache — trying live API`);
  } catch (e) {
    console.log(`VSCO lookup: cache read failed (${e.message}) — trying live API`);
  }

  // 2. Fall back to live API (paginated)
  try {
    let page = 1;
    while (true) {
      const res = await fetch(`${VSCO_API_PW}/job?limit=100&page=${page}`, {
        headers: { 'X-API-KEY': VSCO_API_KEY_PW, 'Accept': 'application/json' },
      });
      if (!res.ok) throw new Error(`VSCO API ${res.status}`);
      const data = await res.json();
      const jobs = data.items || [];
      if (jobs.length === 0) break;
      const match = findInList(jobs);
      if (match) return extractIds(match);
      if (page >= (data.meta?.totalPages || 1)) break;
      page++;
    }
    console.log(`VSCO lookup: ${jobId} not found in live API`);
  } catch (e) {
    console.error(`VSCO lookup live API failed: ${e.message}`);
  }

  return { ulid: isUlid ? jobId : null, numericId: isUlid ? null : String(jobId) };
}

// ------------------------------------------------------------
// ZOHO TOKEN MANAGER
// ------------------------------------------------------------
async function getAccessToken() {
  if (cachedAccessToken && Date.now() < tokenExpiresAt - 60000) {
    return cachedAccessToken;
  }
  const { default: fetch } = await import('node-fetch');
  const res = await fetch(`${ZOHO_AUTH_BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type:    'refresh_token',
      client_id:     ZOHO_CLIENT_ID,
      client_secret: ZOHO_CLIENT_SECRET,
      refresh_token: ZOHO_REFRESH_TOKEN,
    }),
  });
  const data = await res.json();
  if (!data.access_token) throw new Error(`Token refresh failed: ${JSON.stringify(data)}`);
  cachedAccessToken = data.access_token;
  tokenExpiresAt    = Date.now() + (data.expires_in * 1000);
  console.log('Zoho access token refreshed');
  return cachedAccessToken;
}

// ------------------------------------------------------------
// ZOHO API HELPER
// ------------------------------------------------------------
async function zohoRequest(path, method = 'GET', body = null) {
  const { default: fetch } = await import('node-fetch');
  const token = await getAccessToken();
  const url   = `${ZOHO_BASE}${path}`;
  const opts  = {
    method,
    headers: {
      'Authorization': `Zoho-oauthtoken ${token}`,
      'Content-Type':  'application/json',
    },
  };
  if (body) opts.body = JSON.stringify(body);
  const res  = await fetch(url, opts);
  const data = await res.json();
  if (data.code !== 0) throw new Error(`Zoho error ${data.code}: ${data.message}`);
  return data;
}

// ------------------------------------------------------------
// FIND EXISTING ZOHO CONTACT BY EMAIL
// ------------------------------------------------------------
async function findZohoContact(email) {
  const { default: fetch } = await import('node-fetch');
  const token = await getAccessToken();
  const url   = `${ZOHO_BASE}/contacts?organization_id=${ZOHO_ORG}&search_text=${encodeURIComponent(email)}`;
  const res   = await fetch(url, {
    headers: { 'Authorization': `Zoho-oauthtoken ${token}` },
  });
  const data     = await res.json();
  const contacts = data.contacts || [];
  return contacts.find(c => c.email === email) || null;
}

// ------------------------------------------------------------
// CREATE OR UPDATE ZOHO CONTACT
// ------------------------------------------------------------
async function syncZohoContact(payload) {
  const { firstName, lastName, email, phone, address: rawAddress, numericJobId, vscoUlid } = payload;

  const contactName  = `${firstName} ${lastName}`.trim();
  const addr         = parseAddress(rawAddress);
  const cleanedPhone = cleanPhone(phone);

  const customFields = [];
  if (numericJobId) customFields.push({ label: 'VSCO Job ID', value: String(numericJobId) });
  if (vscoUlid)     customFields.push({ label: 'VSCO ULID',   value: vscoUlid });

  const contactBody = {
    contact_name:      contactName,
    contact_type:      'customer',
    customer_sub_type: 'individual',
    first_name:        firstName,
    last_name:         lastName,
    billing_address: {
      address: addr.address,
      city:    addr.city,
      zip:     addr.zip,
      country: addr.country,
    },
    custom_fields: customFields,
    contact_persons: [{
      first_name:         firstName,
      last_name:          lastName,
      email:              email,
      phone:              cleanedPhone,
      is_primary_contact: true,
    }],
  };

  const existing = email ? await findZohoContact(email) : null;

  if (existing) {
    console.log(`Updating existing Zoho contact: ${contactName} (${existing.contact_id})`);
    await zohoRequest(
      `/contacts/${existing.contact_id}?organization_id=${ZOHO_ORG}`,
      'PUT',
      contactBody
    );
    return { action: 'updated', contact_id: existing.contact_id, name: contactName };
  } else {
    console.log(`Creating new Zoho contact: ${contactName}`);
    const result = await zohoRequest(
      `/contacts?organization_id=${ZOHO_ORG}`,
      'POST',
      contactBody
    );
    const newId = result.contact?.contact_id;
    return { action: 'created', contact_id: newId, name: contactName };
  }
}

// ------------------------------------------------------------
// PARSE INCOMING REQUEST BODY
// ------------------------------------------------------------
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end',  () => {
      try {
        if (req.headers['content-type']?.includes('application/json')) {
          resolve(JSON.parse(data));
        } else {
          const params = new URLSearchParams(data);
          const obj = {};
          for (const [k, v] of params) obj[k] = v;
          resolve(obj);
        }
      } catch (e) {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

// ------------------------------------------------------------
// COUPLE RESOLUTION
// The VSCO booking email has four partner slots — bride, groom, bride_2 and
// groom_2 — and fills the pair that applies. Which pair is populated is what
// identifies the couple type, so the portal no longer has to assume BG and
// wait for Jeff to correct it by hand.
//
// Roles use VSCO's own vocabulary ('Bride' / 'Groom') because that's what the
// clients table stores and what /admin's dropdown offers.
// ------------------------------------------------------------
function resolveCouple(body) {
  const g = (...keys) => {
    for (const k of keys) {
      const v = (body[k] || '').toString().trim();
      if (v) return v;
    }
    return '';
  };

  const brideFirst  = g('first_name', 'bride_first_name', 'bride.first_name', 'firstName');
  const brideLast   = g('last_name', 'bride_last_name', 'bride.last_name', 'lastName');
  const brideEmail  = g('email', 'bride_email', 'bride.email');
  const bridePhone  = g('mobile', 'bride_mobile', 'bride.cell_phone');

  const groomFirst  = g('groom_first_name', 'groom.first_name');
  const groomLast   = g('groom_last_name', 'groom.last_name');
  const groomEmail  = g('groom_email', 'groom.email');
  const groomPhone  = g('groom_mobile', 'groom.cell_phone');

  const bride2First = g('bride2_first_name', 'bride_2_first_name', 'bride_2.first_name');
  const bride2Last  = g('bride2_last_name', 'bride_2_last_name', 'bride_2.last_name');
  const bride2Email = g('bride2_email', 'bride_2_email', 'bride_2.email');

  const groom2First = g('groom2_first_name', 'groom_2_first_name', 'groom_2.first_name');
  const groom2Last  = g('groom2_last_name', 'groom_2_last_name', 'groom_2.last_name');
  const groom2Email = g('groom2_email', 'groom_2_email', 'groom_2.email');

  // Two brides
  if (bride2First) {
    return {
      partner1First: brideFirst, partner1Last: brideLast, partner1Role: 'Bride',
      partner2First: bride2First, partner2Last: bride2Last, partner2Role: 'Bride',
      primaryEmail: brideEmail || bride2Email,
      primaryPhone: bridePhone,
      coupleType: 'bb',
    };
  }

  // Two grooms — note there is no bride at all here, which is exactly the case
  // that used to be rejected upstream for having no bride first name or email.
  if (groom2First) {
    return {
      partner1First: groomFirst, partner1Last: groomLast, partner1Role: 'Groom',
      partner2First: groom2First, partner2Last: groom2Last, partner2Role: 'Groom',
      primaryEmail: groomEmail || groom2Email,
      primaryPhone: groomPhone,
      coupleType: 'gg',
    };
  }

  // Bride & groom — the historic default, and still ~95% of bookings.
  return {
    partner1First: brideFirst, partner1Last: brideLast, partner1Role: 'Bride',
    partner2First: groomFirst, partner2Last: groomLast, partner2Role: 'Groom',
    primaryEmail: brideEmail || groomEmail,
    primaryPhone: bridePhone || groomPhone,
    coupleType: 'bg',
  };
}

// ------------------------------------------------------------
// HTTP SERVER
// ------------------------------------------------------------
// ─── GALLERY PIPELINE HELPERS ───────────────────────────────────────────────
// Shared by /gallery-queue, /gallery-state and the /board page.
// Localhost only: tunnel requests carry cf-connecting-ip and a public Host, both refused.
function isLocalReq(req) {
  const host = (req.headers.host || '').split(':')[0];
  return !req.headers['cf-connecting-ip'] && (host === 'localhost' || host === '127.0.0.1');
}
// The gallery board (and only the board) is also open to the home network, so Sarah can use it
// from her machine (Jeff, 17 Oct 2026): private-range source addresses only, and never anything
// that came through the Cloudflare tunnel (cloudflared connects from localhost but always adds
// cf-connecting-ip).
function isLanReq(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['cf-ray']) return false;
  const ip = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1'
    || /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    || /^169\.254\./.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip);
}
function readRawBody(req) {
  return new Promise((resolve, reject) => { let d = ''; req.on('data', c => { d += c; }); req.on('end', () => resolve(d)); req.on('error', reject); });
}
async function buildGalleryWorklist() {
  const { buildQueue } = await import('./shootproof/ops/queue-lib.mjs');
  const q = await buildQueue({ enrich: true });
  let stateMap = {};
  if (SUPABASE_KEY) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/gallery_pipeline?select=*`, {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` },
    });
    if (r.ok) for (const row of await r.json()) stateMap[row.vsco_job_id] = row;
  }
  // First-dance song from the portal questionnaire → length + photo count for the slideshow.
  // Best-effort: a failure here just leaves the song off the board.
  const songMap = {};
  try {
    if (SUPABASE_KEY) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/clients?select=vsco_job_id,questionnaire_responses(song:data->>first_dance_song)&vsco_job_id=not.is.null`, {
        headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` },
      });
      if (r.ok) for (const c of await r.json()) {
        const qr = Array.isArray(c.questionnaire_responses) ? c.questionnaire_responses[0] : c.questionnaire_responses;
        if (qr && qr.song) songMap[c.vsco_job_id] = qr.song;
      }
    }
    const { songInfo } = await import('./shootproof/ops/song-lib.mjs');
    const music = await import('./shootproof/ops/music-lib.mjs');
    const { cleanCouple } = await import('./shootproof/ops/board-lib.mjs');
    await music.rescanLocal().catch(e => console.error('music rescan:', e.message));   // new purchases show up on Refresh
    const fixes = music.overrides();   // songs Jeff gave directly (questionnaire blank / wrong)
    for (const w of q.worklist) {
      const raw = fixes[w.vscoJobId] || songMap[w.vscoJobId];
      if (!raw) continue;
      w.firstDance = await songInfo(raw);
      // Jeff's own copy wins: its length is the truth for the photo count; Apple Music is the fallback.
      if (w.firstDance.status === 'tbc') continue;
      const local = await music.findLocalCached({ raw, artist: w.firstDance.artist, title: w.firstDance.title, penalty: w.firstDance.penalty });
      if (local) w.firstDance = { ...w.firstDance, local };
      // Slideshow still to make (video not done, not an elopement) → couple folder + track in RAW Footage, once.
      const st = stateMap[w.vscoJobId] || {};
      if (!st.stage_video && !st.stage_complete && !/elopement/i.test(w.couple)) {
        try {
          const couple = cleanCouple(w.couple);   // as booked in VSCO (gallery names can carry typos)
          await music.ensureCoupleFolder(couple);
          if (local && !local.protected && !local.otherVersion) w.firstDance.copied = await music.copyForSlideshow(w.vscoJobId, couple, local);
        } catch (e) { console.error(`slideshow song ${w.couple}:`, e.message); }
      }
    }
  } catch (e) { console.error('first-dance songs:', e.message); }
  const worklist = q.worklist
    .map(w => {
      const s = stateMap[w.vscoJobId] || {};
      return { ...w, state: {
        // A gallery that's already a proper wedding gallery counts as set up,
        // even if it was built outside the board (no stage_setup row).
        setup: !!s.stage_setup || w.status === 'delivered' || w.status === 'wedding-ready',
        freeDigitals: !!s.stage_free_digitals, complete: !!s.stage_complete,
        video: !!s.stage_video,
        password: s.gallery_password || w.proposedPassword || null,
        eventId: s.event_id || (w.gallery && w.gallery.id) || null,
      } };
    })
    .filter(w => !w.state.complete) // Complete drops off the board
    .sort((a, b) => (a.weddingDate || '').localeCompare(b.weddingDate || '')); // oldest wedding first
  return { worklist, generatedAt: q.generatedAt };
}
async function saveGalleryState(b) {
  if (!SUPABASE_KEY) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set');
  if (!b.vsco_job_id) throw new Error('vsco_job_id required');
  const row = { vsco_job_id: b.vsco_job_id, updated_at: new Date().toISOString() };
  for (const k of ['couple', 'wedding_date', 'event_id', 'gallery_password', 'stage_setup', 'stage_free_digitals', 'stage_complete', 'stage_video', 'notes']) {
    if (b[k] !== undefined) row[k] = b[k];
  }
  const r = await fetch(`${SUPABASE_URL}/rest/v1/gallery_pipeline?on_conflict=vsco_job_id`, {
    method: 'POST',
    headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify(row),
  });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const saved = await r.json();
  return Array.isArray(saved) ? saved[0] : saved;
}
// The ShootProof + VSCO scan takes ~25s, so the board reads a cache that is rebuilt in the
// background every 15 min and straight after each board action. A stale cache is served while
// a rebuild runs; only a cold start waits.
const galleryBoardCache = { data: null, at: 0, refreshing: null };
function galleryBoardQueue({ refresh = false } = {}) {
  const fresh = galleryBoardCache.data && Date.now() - galleryBoardCache.at < 15 * 60 * 1000;
  if (!refresh && fresh) return Promise.resolve(galleryBoardCache.data);
  if (!galleryBoardCache.refreshing) {
    galleryBoardCache.refreshing = buildGalleryWorklist()
      .then(d => { galleryBoardCache.data = d; galleryBoardCache.at = Date.now(); return d; })
      .finally(() => { galleryBoardCache.refreshing = null; });
  }
  return (!refresh && galleryBoardCache.data) ? Promise.resolve(galleryBoardCache.data) : galleryBoardCache.refreshing;
}
setInterval(() => { galleryBoardQueue({ refresh: true }).catch(e => console.error('board refresh:', e.message)); }, 15 * 60 * 1000).unref();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  // Health check
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'vsco-webhook-listener' }));
    return;
  }

  // ─── SHOOTPROOF OAUTH CALLBACK (one-time authorization) ──────────────────
  // Captures the authorization code from ShootProof and drops it where
  // shootproof/authorize.mjs can pick it up. No untrusted query params are
  // reflected into the HTML response. Values are logged server-side only.
  if (req.method === 'GET' && url.pathname === '/shootproof/callback') {
    const code  = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const oauthError = url.searchParams.get('error');
    if (code) {
      try {
        writeFileSync(
          join(__dir, 'shootproof', '.oauth-code.json'),
          JSON.stringify({ code, state, at: Date.now() }),
          'utf8'
        );
        console.log('[shootproof] authorization code captured');
      } catch (e) {
        console.error('[shootproof] could not write oauth code file:', e.message);
      }
    } else {
      console.error('[shootproof] callback without code; error=', oauthError);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><meta charset="utf-8"><title>ShootProof authorization</title>' +
      '<body style="font-family:system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem">' +
      (code
        ? '<h1>Authorization received ✓</h1><p>You can close this tab and return to your terminal — the authorize script will continue automatically.</p>'
        : '<h1>Authorization failed</h1><p>No authorization code was returned. Check the terminal and try again.</p>') +
      '</body>'
    );
    return;
  }

  // ─── VSCO BOOKING → ZOHO + PORTAL ────────────────────────────────────────
  if (req.method === 'POST' && url.pathname === '/webhook/vsco-booking') {
    try {
      const body = await readBody(req);

      console.log('Received webhook payload:', JSON.stringify(body, null, 2));

      if (WEBHOOK_SECRET && body.secret !== WEBHOOK_SECRET) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      // The booking email carries four possible partner slots. VSCO fills the
      // pair that applies, which is what tells us the couple type:
      //   bride + groom   -> BG      bride + bride_2 -> BB      groom + groom_2 -> GG
      // A two-groom booking has NO bride fields, so anything keyed off the
      // bride alone must fall back to the groom or the booking is lost.
      const couple = resolveCouple(body);

      const payload = {
        firstName: couple.partner1First || body.firstName || '',
        lastName:  couple.partner1Last  || body.lastName  || '',
        email:     couple.primaryEmail  || '',
        phone:     couple.primaryPhone  || body.phone || body.cell_phone || '',
        address:   body.address     || '',
        jobId:     body.job_id      || body.jobId      || '',
      };

      if (!payload.email && !payload.firstName) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'No contact data in payload' }));
        return;
      }

      // Resolve both VSCO IDs (ULID + numeric) from whichever form the email sent
      let vscoUlid = null, numericJobId = null;
      if (payload.jobId) {
        ({ ulid: vscoUlid, numericId: numericJobId } = await lookupVscoIds(payload.jobId));
      }

      // Sync to Zoho
      const result = await syncZohoContact({ ...payload, vscoUlid, numericJobId });
      console.log('Zoho sync result:', result);

      // Create client portal (fire-and-forget — doesn't block response)
      if (PORTAL_SECRET) {
        const rawDate      = body.wedding_date     || body['wedding_day.start_date'] || '';
        const rawTime      = body.ceremony_time    || body['ceremony.start_time']    || '';
        const weddingVenue = body.wedding_venue    || body['job.custom.wedding_venue'] || '';
        const ceremonyAddr = body.ceremony_address || '';
        const receptionAddr= body.reception_address|| '';
        const packageName  = body.package_name     || body.collection || '';

        // The booking form's dedicated address fields are the source of truth for
        // the ceremony/reception split. Fall back to the single Wedding Venue field
        // for the ceremony when no ceremony address was provided.
        const ceremonyVenue  = ceremonyAddr || weddingVenue || '';
        const receptionVenue = receptionAddr || '';

        fetch(`${PORTAL_BASE}/api/webhooks/vsco-job?secret=${PORTAL_SECRET}`, {
          method:  'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            partner1_name:   `${couple.partner1First} ${couple.partner1Last}`.trim() || `${payload.firstName} ${payload.lastName}`.trim(),
            partner2_name:   `${couple.partner2First} ${couple.partner2Last}`.trim() || null,
            partner1_role:   couple.partner1Role,
            partner2_role:   couple.partner2Role,
            email:           payload.email,
            wedding_date:    normaliseDate(rawDate),
            ceremony_venue:  ceremonyVenue || null,
            reception_venue: receptionVenue || null,
            ceremony_time:   normaliseTime(rawTime),
            package_name:    packageName || null,
            vsco_job_id:     vscoUlid || payload.jobId,
            zoho_contact_id: result.contact_id || null,
          }),
        }).then(r => r.json()).then(d => console.log('Portal result:', JSON.stringify(d)))
          .catch(e => console.error('Portal creation failed:', e.message));
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, ...result }));

    } catch (err) {
      console.error('Webhook error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ─── PRE-WED SHOOT HANDLER ────────────────────────────────────────────────
  if (req.method === 'POST' && url.pathname === '/webhook/calendly-prewed') {
    try {
      const body      = await readBody(req);
      const eventType = body.event;
      const data      = body.payload;
      // Calendly v2 webhook: event name is at scheduled_event.name, NOT event_type.name
      const eventName = data?.scheduled_event?.name || data?.event_type?.name || '';

      if (!eventName.includes('Pre-Wed')) {
        res.writeHead(200); res.end('OK - not Pre-Wed'); return;
      }

      const invitee   = data.invitee || data;
      const email     = (invitee.email || '').toLowerCase().trim();
      const name      = invitee.name || '';
      const shootDate = data.event?.start_time || data.start_time || '';

      let newStatus;
      if (eventType === 'invitee.created')       newStatus = 'Is Booked';
      else if (eventType === 'invitee.canceled') newStatus = 'Not Yet Booked';
      else { res.writeHead(200); res.end('OK'); return; }

      console.log(`Pre-Wed ${eventType}: ${name} (${email})`);

      // Write shoot date + reschedule URL to Supabase (powers the client portal)
      const shootAt       = eventType === 'invitee.created' ? (data?.scheduled_event?.start_time ?? null) : null;
      const rescheduleUrl = eventType === 'invitee.created' ? (data?.reschedule_url ?? null)              : null;
      const slug          = (data?.tracking?.utm_content || '').trim() || null;
      await writePrewedToSupabase(email, shootAt, rescheduleUrl, slug);

      const result = await pwProcessBooking(email, name, shootDate, newStatus);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      console.error('Pre-Wed error:', err.message);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/webhook/calendly-prewed/refresh') {
    try {
      await pwBuildCache();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, cached: pwCache.jobs.length }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health/prewed') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok', service: 'vsco-prewed-proxy',
      cached: pwCache.jobs.length,
      cacheAge: Math.round((Date.now() - pwCache.loadedAt) / 60000) + 'm',
    }));
    return;
  }

  // ─── PAYMENT SYNC ─────────────────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/sync-payments') {
    const t0 = Date.now();
    // Localhost only — every legitimate caller (Raycast script, the MCP
    // sync_payments proxy, the dashboard via that proxy) hits localhost:3456
    // directly, and the Cloudflare worker never forwards this path. Same rule
    // as /portal-state: requests arriving through the public tunnel are
    // refused so nobody outside this Mac can trigger payment recording.
    {
      const host = (req.headers.host || '').split(':')[0];
      if (req.headers['cf-connecting-ip'] || (host !== 'localhost' && host !== '127.0.0.1')) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
    }
    // dry_run=1 runs the full match + dedupe pipeline but records nothing:
    // would-be payments come back with status "dry_run" instead.
    const dryRun = url.searchParams.get('dry_run') === '1';
    (async () => {
      try {
        const NON_JOP  = new Set(['01dys6x70rk9b9v3jew7b49qk5','01e1f718r8p6d8nzasdn1zy4ar']);

        // Build dual lookup: both ULID and numeric job ID → job
        const cacheRaw = readFileSync('/Users/jeff/mcp-workspace/vsco-cache.json', 'utf8');
        const { jobs: allJobs } = JSON.parse(cacheRaw);
        const byUlid    = new Map();
        const byNumeric = new Map();
        for (const j of allJobs) {
          if (j.stage !== 'booked' || NON_JOP.has(j.brandId) || (j.accountBalance || 0) <= 0) continue;
          const job = { id: j.id, displayName: j.name || j.title, outstanding: j.accountBalance / 100 };
          byUlid.set(j.id, job);
          // Extract numeric ID from managerHref e.g. https://workspace.vsco.co/jobs/view/10591092
          const numericMatch = j.links?.self?.managerHref?.match(/\/jobs\/view\/(\d+)/);
          if (numericMatch) byNumeric.set(numericMatch[1], job);
        }

        const since = new Date(); since.setDate(since.getDate() - 120);
        const sinceStr = since.toISOString().split('T')[0];
        const { default: fetch } = await import('node-fetch');
        // Silent-skip visibility — every reason an invoice does not reach the
        // sync step gets recorded so the dashboard can show what happened
        // instead of the misleading "Already in sync" catch-all.
        const skipped = { too_small: 0, too_old: 0, no_vsco_id: [], vsco_id_no_match: [] };
        let candidatesSeen = 0;
        let zohoInvoices = []; let page = 1;
        while (true) {
          const token = await getAccessToken();
          const r = await fetch(`${ZOHO_BASE}/invoices?organization_id=${ZOHO_ORG}&status=paid&per_page=200&page=${page}`, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
          const d = await r.json(); const invoices = d.invoices || [];
          if (!invoices.length) break;
          for (const inv of invoices) {
            candidatesSeen++;
            if ((inv.total||0) <= 600) { skipped.too_small++; continue; }
            const payDate = inv.last_payment_date || inv.date || '';
            if (payDate && payDate < sinceStr) { skipped.too_old++; continue; }
            // The VSCO ID may live in either of two Zoho custom fields that
            // coexist: the legacy "VSCO Job ID" (cf_vsco_job_id) or the modern
            // "VSCO ULID" (cf_vsco_ulid). A contact may carry one, the other, or
            // both — contacts created since the webhook fix have only "VSCO ULID",
            // so we must accept either label or their payments are silently skipped.
            // Falls back to contact-level lookup later if neither is set here.
            const vscoJobId = (inv.custom_fields || [])
              .find(f => f.label === 'VSCO Job ID' || f.label === 'VSCO ULID')?.value || '';
            zohoInvoices.push({ customer_name: inv.customer_name, amount: inv.total, date: payDate, invoice_number: inv.invoice_number, vscoJobId, customer_id: inv.customer_id });
          }
          const oldest = invoices[invoices.length-1]; const od = oldest?.last_payment_date||oldest?.date||'';
          if (od && od < sinceStr) break; if (!d.page_context?.has_more_page) break; page++;
        }

        // Build a contact-level VSCO Job ID cache for invoices that lack it
        const contactJobIdCache = new Map(); // customer_id → vscoJobId

        const matches = [];
        for (const inv of zohoInvoices) {
          let vscoJobId = inv.vscoJobId;

          // If not on the invoice, try the contact record
          if (!vscoJobId && inv.customer_id) {
            if (!contactJobIdCache.has(inv.customer_id)) {
              try {
                const token = await getAccessToken();
                const cr = await fetch(`${ZOHO_BASE}/contacts/${inv.customer_id}?organization_id=${ZOHO_ORG}`, { headers: { Authorization: `Zoho-oauthtoken ${token}` } });
                const cd = await cr.json();
                // Same dual-label rule as the invoice lookup above: accept either
                // the legacy "VSCO Job ID" or the modern "VSCO ULID" custom field.
                const contactField = (cd.contact?.custom_fields || [])
                  .find(f => f.label === 'VSCO Job ID' || f.label === 'VSCO ULID');
                contactJobIdCache.set(inv.customer_id, contactField?.value || '');
              } catch(e) {
                contactJobIdCache.set(inv.customer_id, '');
              }
            }
            vscoJobId = contactJobIdCache.get(inv.customer_id) || '';
          }

          if (!vscoJobId) {
            skipped.no_vsco_id.push({ customer: inv.customer_name, invoice: inv.invoice_number, amount: inv.amount });
            console.log(`sync-payments SKIP no VSCO ID: ${inv.customer_name} inv ${inv.invoice_number} £${inv.amount}`);
            continue;
          }
          const job = byUlid.get(vscoJobId) || byNumeric.get(vscoJobId);
          if (!job) {
            skipped.vsco_id_no_match.push({ customer: inv.customer_name, invoice: inv.invoice_number, amount: inv.amount, vsco_id: vscoJobId });
            console.log(`sync-payments SKIP VSCO ID no active-job match (probably settled or non-JOP): ${inv.customer_name} inv ${inv.invoice_number} £${inv.amount} vsco=${vscoJobId}`);
            continue;
          }
          matches.push({ inv: { ...inv, vscoJobId }, job });
        }

        if (!matches.length) {
          // Even when nothing to sync, surface WHY — the skipped breakdown tells
          // the user whether anything actionable was silently dropped.
          const actionable = skipped.no_vsco_id.length + skipped.vsco_id_no_match.length;
          res.writeHead(200,{'Content-Type':'application/json'});
          res.end(JSON.stringify({
            synced: 0, failed: 0, skipped: 0,
            candidates_seen: candidatesSeen,
            skipped_breakdown: skipped,
            message: actionable > 0
              ? `Nothing to sync — but ${actionable} paid invoice(s) could not be matched. Check skipped_breakdown.`
              : 'Already in sync',
            ms: Date.now()-t0
          }));
          return;
        }

        const VSCO_KEY = process.env.VSCO_API_KEY||'5a2ef52b-5a26-d3da-defa-dee9ce12-95e2da252851';
        const vscoHdr  = {'X-API-KEY':VSCO_KEY,'Content-Type':'application/json'};

        // ── Idempotency: never record the same Zoho payment twice ──────────
        // VSCO does NOT persist the memo we send (verified 2 Jul 2026: every
        // auto-synced payment comes back memo:null), so the dedupe key is
        // (jobId, amount, received date): if the job already has a payment of
        // this exact amount on this exact date — however it was recorded —
        // this invoice has already hit VSCO and is skipped. Protects against
        // stale caches, invoice totals that don't zero the VSCO balance, and
        // reruns after a failed apply step — all of which previously
        // double-recorded. (~6 pages; only fetched when matches exist.)
        const paymentsByJob = new Map(); // jobId → [{amount(pence), received}]
        try {
          let pPage = 1, pTotal = 1;
          do {
            const pr = await fetch(`https://workspace.vsco.co/api/v2/payment?limit=100&page=${pPage}`, { headers: vscoHdr });
            if (!pr.ok) throw new Error(`payment list HTTP ${pr.status}`);
            const pd = await pr.json();
            for (const p of (pd.items || [])) {
              if (!p.jobId) continue;
              const list = paymentsByJob.get(p.jobId) || [];
              list.push({ amount: p.amount || 0, received: String(p.received || '').slice(0, 10) });
              paymentsByJob.set(p.jobId, list);
            }
            pTotal = pd.meta?.totalPages || 1;
            pPage++;
          } while (pPage <= pTotal);
        } catch (err) {
          // If existing payments can't be verified, do NOT record blind — a
          // duplicate payment is worse than a delayed sync.
          res.writeHead(502, {'Content-Type':'application/json'});
          res.end(JSON.stringify({ error: `Could not verify existing VSCO payments (${err.message}) — sync aborted, nothing recorded.`, ms: Date.now()-t0 }));
          return;
        }

        const results  = [];
        for (const { inv, job } of matches) {
          const amtPence = Math.round(inv.amount*100);
          const invDate  = String(inv.date || '').slice(0, 10);
          // Same amount within ±45 days counts as already recorded: manual
          // recordings drift from Zoho's payment date (verified in live data),
          // and a wrongly-skipped payment is visible + recoverable while a
          // duplicate recording silently corrupts the balance. The window is
          // tight enough not to catch coincidental same-amount payments from
          // previous years (deposits, print orders).
          const DATE_SLOP_MS = 45 * 24 * 60 * 60 * 1000;
          const invT = Date.parse(invDate);
          const existing = (paymentsByJob.get(job.id) || []).find(p => {
            if (p.amount !== amtPence) return false;
            const pT = Date.parse(p.received);
            if (isNaN(invT) || isNaN(pT)) return invDate && p.received === invDate;
            return Math.abs(pT - invT) <= DATE_SLOP_MS;
          });
          if (existing) {
            results.push({job:job.displayName,amount:inv.amount,status:'skipped',reason:`£${inv.amount} already in VSCO (received ${existing.received}, Zoho date ${invDate})`});
            continue;
          }
          if (dryRun) {
            results.push({job:job.displayName,amount:inv.amount,status:'dry_run',invoice:inv.invoice_number});
            continue;
          }
          try {
            // Fetch orders for this VSCO job. A single job can have multiple
            // orders (e.g. a settled deposit order + a still-open balance order),
            // so we can't blindly take items[0] — that's how Tahlula's £2,200
            // payment ended up orphaned against her stale £600 deposit order in
            // Jul 2026. Prefer the order whose remaining balance matches this
            // Zoho invoice's amount; fall back to any order still owed money;
            // fall back to items[0] only when no other signal is available.
            const ordRes = await fetch(`https://tave.io/v2/job/${job.id}/order`, { headers: vscoHdr });
            if (!ordRes.ok) throw new Error(`fetch orders HTTP ${ordRes.status}`);
            const ordData = await ordRes.json();
            const orders = ordData.items || [];
            if (!orders.length) throw new Error('No order');
            const chosen = orders.find(o => (o.balance || 0) === amtPence)
                        || orders.find(o => (o.balance || 0) > 0)
                        || orders[0];
            const orderId = chosen.id;

            const pmtRes = await fetch('https://workspace.vsco.co/api/v2/payment', {
              method: 'POST', headers: vscoHdr,
              body: JSON.stringify({
                jobId: job.id, amount: amtPence, status: 'posted',
                paymentMethodId: '014gkqrfa0z0v4e1hym1nhgwsy',
                received: inv.date,
                memo: `Zoho INV-${inv.invoice_number} (auto-sync)`
              })
            });
            if (!pmtRes.ok) throw new Error(`create payment HTTP ${pmtRes.status}: ${(await pmtRes.text()).slice(0, 200)}`);
            const pmtData = await pmtRes.json();
            if (!pmtData.id) throw new Error('create payment returned no id');

            const applyRes = await fetch(`https://tave.io/v2/payment/${pmtData.id}/apply`, {
              method: 'POST', headers: vscoHdr,
              body: JSON.stringify({ orderId, amount: amtPence })
            });
            if (!applyRes.ok) throw new Error(`apply payment HTTP ${applyRes.status}: ${(await applyRes.text()).slice(0, 200)}`);

            results.push({ job: job.displayName, amount: inv.amount, status: 'synced', order_title: chosen.title || chosen.name || null });
            console.log('sync-payments synced: '+job.displayName+(chosen.title ? ' → order '+chosen.title : ''));
          } catch(err) {
            results.push({ job: job.displayName, amount: inv.amount, status: 'failed', error: err.message });
            console.error('sync-payments FAILED: '+job.displayName+' — '+err.message);
          }
        }
        const synced=results.filter(r=>r.status==='synced').length, failed=results.filter(r=>r.status==='failed').length;
        const skippedCount=results.filter(r=>r.status==='skipped').length, wouldSync=results.filter(r=>r.status==='dry_run').length;
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify(Object.assign(
          { synced, failed, skipped: skippedCount },
          dryRun ? { dry_run: true, would_sync: wouldSync } : {},
          { candidates_seen: candidatesSeen, skipped_breakdown: skipped, results, ms: Date.now()-t0 }
        )));
      } catch(err) { console.error('sync-payments error:',err.message); res.writeHead(500,{'Content-Type':'application/json'}); res.end(JSON.stringify({error:err.message})); }
    })(); return;
  }

  // ─── PORTAL STATE ─────────────────────────────────────────────────────────
  // Read-only view of per-client portal flags (currently payments_disabled),
  // consumed by the JOP Invoice Run dashboard via the get_portal_state MCP
  // tool in index.js. Localhost only: this server is also reachable through
  // the public Cloudflare tunnel, and client rows must never be served there —
  // tunnel requests carry cf-connecting-ip and a public Host, both refused.
  if (req.method === 'GET' && url.pathname === '/portal-state') {
    const t0 = Date.now();
    (async () => {
      try {
        const host = (req.headers.host || '').split(':')[0];
        if (req.headers['cf-connecting-ip'] || (host !== 'localhost' && host !== '127.0.0.1')) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        if (!SUPABASE_KEY) throw new Error('SUPABASE_SERVICE_ROLE_KEY not set');
        const fields = 'vsco_job_id,zoho_contact_id,payments_disabled,partner1_name';
        const r = await fetch(`${SUPABASE_URL}/rest/v1/clients?select=${fields}`, {
          headers: { 'apikey': SUPABASE_KEY, 'Authorization': `Bearer ${SUPABASE_KEY}` },
        });
        if (!r.ok) throw new Error(`Supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
        const clients = await r.json();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ clients, count: clients.length, ms: Date.now() - t0 }));
      } catch (err) {
        console.error('portal-state error:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    })(); return;
  }

  // ─── GALLERY QUEUE (read) ─────────────────────────────────────────────────
  // Read-only worklist for the gallery-setup dashboard: VSCO↔ShootProof matches +
  // role-based groom surname (via ./shootproof/ops/queue-lib.mjs) merged with the
  // gallery_pipeline state table. Localhost only (same guard as /portal-state).
  // Isolated: dynamic import + own try/catch, so it can never affect other routes.
  if (req.method === 'GET' && url.pathname === '/gallery-queue') {
    const t0 = Date.now();
    (async () => {
      try {
        if (!isLocalReq(req)) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
        const q = await buildGalleryWorklist();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ worklist: q.worklist, generatedAt: q.generatedAt, ms: Date.now() - t0 }));
      } catch (err) {
        console.error('gallery-queue error:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    })(); return;
  }

  // ─── GALLERY BOARD (self-serve page) ─────────────────────────────────────
  // The gallery-setup board as a page on this Mac (http://localhost:3456/board), so Jeff can
  // work it without a Claude session. The queue is cached and refreshed in the background;
  // actions run the same sp.mjs / wedding-video.mjs scripts (dry-run → commit) via
  // shootproof/ops/board-lib.mjs. Home network only (isLanReq) — the tunnel must never reach these.
  if (url.pathname === '/board' || url.pathname.startsWith('/board/')) {
    (async () => {
      try {
        if (!isLanReq(req)) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
        const board = await import('./shootproof/ops/board-lib.mjs');
        const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
        if (req.method === 'GET' && (url.pathname === '/board' || url.pathname === '/board/')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'shootproof/ops/board.html')));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/board/api/queue') {
          const q = await galleryBoardQueue({ refresh: url.searchParams.get('refresh') === '1' });
          json(200, { worklist: q.worklist.map(board.decorate), generatedAt: q.generatedAt, refreshing: galleryBoardCache.refreshing });
          return;
        }
        if (req.method === 'GET' && url.pathname.startsWith('/board/api/run/')) {
          const r = board.getRun(url.pathname.split('/').pop());
          r ? json(200, r) : json(404, { error: 'unknown run' });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/board/api/run') {
          const b = JSON.parse(await readRawBody(req) || '{}');
          const q = await galleryBoardQueue({});
          const raw = q.worklist.find(w => w.vscoJobId === b.vscoJobId);
          if (!raw) { json(404, { error: 'That couple is not on the board.' }); return; }
          const row = board.decorate(raw);
          const runId = board.startRun({
            action: b.action, row, overrides: b.overrides || {},
            saveState: (fields) => saveGalleryState({ vsco_job_id: row.vscoJobId, couple: row.couple, wedding_date: row.weddingDate, ...fields }),
            onDone: () => { galleryBoardQueue({ refresh: true }).catch(e => console.error('board refresh:', e.message)); },
          });
          json(200, { runId });
          return;
        }
        json(404, { error: 'Not found' });
      } catch (err) {
        console.error('board error:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    })(); return;
  }

  // ─── GALLERY STATE (write) ────────────────────────────────────────────────
  // Upsert one wedding's pipeline tick(s) into gallery_pipeline. Localhost only.
  if (req.method === 'POST' && url.pathname === '/gallery-state') {
    const t0 = Date.now();
    (async () => {
      try {
        if (!isLocalReq(req)) { res.writeHead(404); res.end(JSON.stringify({ error: 'Not found' })); return; }
        const saved = await saveGalleryState(JSON.parse(await readRawBody(req) || '{}'));
        galleryBoardCache.at = 0; // stale: next board read serves it and rebuilds in the background
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ saved, ms: Date.now() - t0 }));
      } catch (err) {
        console.error('gallery-state error:', err.message);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    })(); return;
  }

  // 404
  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(PORT, async () => {
  console.log(`VSCO webhook listener running on port ${PORT}`);
  console.log(`Endpoint: POST http://localhost:${PORT}/webhook/vsco-booking`);
  console.log(`Pre-Wed:  POST http://localhost:${PORT}/webhook/calendly-prewed`);
  console.log(`Health:   GET  http://localhost:${PORT}/health`);
  if (!ZOHO_CLIENT_ID || !ZOHO_REFRESH_TOKEN) {
    console.warn('⚠️  Zoho credentials not set — check ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN');
  } else {
    console.log('✅ Zoho credentials loaded');
  }
  if (PORTAL_SECRET) {
    console.log('✅ Portal webhook secret loaded');
  } else {
    console.warn('⚠️  PORTAL_WEBHOOK_SECRET not set — portal auto-creation disabled');
  }

  // Startup drain — process any bookings queued while Mac was offline
  const WORKER_BASE  = 'https://webhook.jeffoliverphotography.co.uk';
  const DRAIN_SECRET = 'jop-drain-2026';

  try {
    const { default: fetch } = await import('node-fetch');
    console.log('Checking for queued bookings...');
    const res  = await fetch(`${WORKER_BASE}/drain?secret=${DRAIN_SECRET}`);
    const data = await res.json();

    if (data.count === 0) {
      console.log('No queued bookings.');
    } else {
      console.log(`Found ${data.count} queued booking(s) — processing...`);
      for (const item of data.items) {
        try {
          const result = await syncZohoContact(item.payload);
          console.log(`✅ Drained: ${result.name} (${result.action})`);
          await fetch(`${WORKER_BASE}/ack/${item.key}`, {
            method:  'DELETE',
            headers: { 'x-drain-secret': DRAIN_SECRET },
          });
        } catch (e) {
          console.error(`❌ Failed to drain ${item.key}: ${e.message}`);
        }
      }
    }
  } catch (e) {
    console.warn(`Startup drain skipped: ${e.message}`);
  }
});
