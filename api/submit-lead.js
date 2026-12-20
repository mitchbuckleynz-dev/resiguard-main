// api/submit-lead.js
// Vercel serverless function for the Resiguard enquiry form.
//
// Two independent destinations, each attempted even if the other fails:
//   1. Odoo CRM lead  (needs env var: Odoo  = Odoo API key for ODOO_USER)
//   2. Email copy     (needs env var: RESEND_API_KEY; optional NOTIFY_TO, NOTIFY_FROM)
//
// Default recipient is info@resiguard.co.nz, sent from noreply@resiguard.co.nz
// (resiguard.co.nz verified in Resend). Both can be overridden by env vars.

const ODOO_URL  = 'https://sdnz.odoo.com';
const ODOO_DB   = 'sdnz';
const ODOO_USER = 'mitch@sprinklerdesign.co.nz';

const NOTIFY_TO   = process.env.NOTIFY_TO   || 'info@resiguard.co.nz';
const NOTIFY_FROM = process.env.NOTIFY_FROM || 'Resiguard Website <noreply@resiguard.co.nz>';

const esc = (s) => String(s || '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---------------------------------------------------------------- Odoo ----

async function xmlrpc(endpoint, method, params) {
  const body = `<?xml version="1.0"?>
<methodCall>
  <methodName>${method}</methodName>
  <params>${params}</params>
</methodCall>`;

  const res = await fetch(`${ODOO_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml' },
    body,
  });
  const text = await res.text();

  if (text.includes('<fault>')) {
    const msg = text.match(/<name>faultString<\/name>\s*<value><string>([\s\S]*?)<\/string><\/value>/);
    throw new Error(msg ? msg[1].trim().split('\n').pop() : 'XML-RPC fault');
  }

  const int = text.match(/<value><int>(\d+)<\/int><\/value>/);
  if (int) return parseInt(int[1], 10);

  // authenticate() returns <boolean>0</boolean> on bad credentials
  if (/<boolean>0<\/boolean>/.test(text)) return false;

  return null;
}

// ------------------------------------------------------- Attribution ----
// The form sends where the visitor came from (UTM tags, ad click IDs, referrer),
// captured by /js/tracking.js. Only known keys are kept, as short strings.

const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'gclid', 'gbraid', 'wbraid', 'fbclid', 'landing_page', 'referrer'];

function cleanAttribution(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const k of ATTRIBUTION_KEYS) {
    if (typeof raw[k] === 'string' && raw[k].trim()) out[k] = raw[k].trim().slice(0, 200);
  }
  return out;
}

// One line per field present, for the lead description and the email.
function attributionLines(a) {
  const labels = {
    utm_source: 'Ad source', utm_medium: 'Ad medium', utm_campaign: 'Ad campaign', utm_term: 'Keyword',
    utm_content: 'Ad', gclid: 'Google click ID', gbraid: 'Google click ID (gbraid)',
    wbraid: 'Google click ID (wbraid)', fbclid: 'Meta click ID', landing_page: 'Landing page',
    referrer: 'Referrer',
  };
  return ATTRIBUTION_KEYS.filter((k) => a[k]).map((k) => [labels[k], a[k]]);
}

// Find a utm.source / utm.medium / utm.campaign record by name, or create it.
async function findOrCreateUtm(uid, apiKey, model, name) {
  const found = await xmlrpc('/xmlrpc/2/object', 'execute_kw', `
      <param><value><string>${ODOO_DB}</string></value></param>
      <param><value><int>${uid}</int></value></param>
      <param><value><string>${esc(apiKey)}</string></value></param>
      <param><value><string>${model}</string></value></param>
      <param><value><string>name_search</string></value></param>
      <param><value><array><data><value><string>${esc(name)}</string></value></data></array></value></param>
      <param><value><struct>
        <member><name>operator</name><value><string>=ilike</string></value></member>
        <member><name>limit</name><value><int>1</int></value></member>
      </struct></value></param>`);
  if (found) return found;

  return xmlrpc('/xmlrpc/2/object', 'execute_kw', `
      <param><value><string>${ODOO_DB}</string></value></param>
      <param><value><int>${uid}</int></value></param>
      <param><value><string>${esc(apiKey)}</string></value></param>
      <param><value><string>${model}</string></value></param>
      <param><value><string>name_create</string></value></param>
      <param><value><array><data><value><string>${esc(name)}</string></value></data></array></value></param>
      <param><value><struct></struct></value></param>`);
}

// Fill the lead's Source / Medium / Campaign fields (CRM > lead > Tracking tab).
// Separate from lead creation so a problem here never loses the enquiry.
async function setLeadUtm(uid, apiKey, leadId, a) {
  const fields = [
    ['source_id', 'utm.source', a.utm_source],
    ['medium_id', 'utm.medium', a.utm_medium],
    ['campaign_id', 'utm.campaign', a.utm_campaign],
  ].filter(([, , value]) => value);
  if (!fields.length) return;

  let members = '';
  for (const [field, model, value] of fields) {
    const id = await findOrCreateUtm(uid, apiKey, model, value);
    if (id) members += `<member><name>${field}</name><value><int>${id}</int></value></member>`;
  }
  if (!members) return;

  await xmlrpc('/xmlrpc/2/object', 'execute_kw', `
      <param><value><string>${ODOO_DB}</string></value></param>
      <param><value><int>${uid}</int></value></param>
      <param><value><string>${esc(apiKey)}</string></value></param>
      <param><value><string>crm.lead</string></value></param>
      <param><value><string>write</string></value></param>
      <param><value><array><data>
        <value><array><data><value><int>${leadId}</int></value></data></array></value>
        <value><struct>${members}</struct></value>
      </data></array></value></param>
      <param><value><struct></struct></value></param>`);
}

// ---------------------------------------------------------- Odoo lead ----

async function createOdooLead({ name, email, phone, location, callTime, message, attribution = {} }) {
  const apiKey = process.env.Odoo;
  if (!apiKey) throw new Error('Odoo env variable not set');

  const uid = await xmlrpc('/xmlrpc/2/common', 'authenticate', `
      <param><value><string>${ODOO_DB}</string></value></param>
      <param><value><string>${ODOO_USER}</string></value></param>
      <param><value><string>${esc(apiKey)}</string></value></param>
      <param><value><struct></struct></value></param>`);

  if (!uid) throw new Error(`Odoo rejected login for ${ODOO_USER} - API key invalid or expired`);

  const leadId = await xmlrpc('/xmlrpc/2/object', 'execute_kw', `
      <param><value><string>${ODOO_DB}</string></value></param>
      <param><value><int>${uid}</int></value></param>
      <param><value><string>${esc(apiKey)}</string></value></param>
      <param><value><string>crm.lead</string></value></param>
      <param><value><string>create</string></value></param>
      <param><value><array><data>
        <value><struct>
          <member><name>name</name><value><string>${esc(name)} - Resiguard Enquiry</string></value></member>
          <member><name>email_from</name><value><string>${esc(email)}</string></value></member>
          <member><name>phone</name><value><string>${esc(phone)}</string></value></member>
          <member><name>street</name><value><string>${esc(location)}</string></value></member>
          <member><name>description</name><value><string>Source: Resiguard landing page&#10;Location: ${esc(location) || 'Not provided'}&#10;Phone: ${esc(phone) || 'Not provided'}&#10;Best time to call: ${esc(callTime) || 'Not given'}${message ? `&#10;&#10;Message:&#10;${esc(message).replace(/\r?\n/g, '&#10;')}&#10;` : ''}${attributionLines(attribution).map(([label, value]) => `&#10;${label}: ${esc(value)}`).join('')}</string></value></member>
        </struct></value>
      </data></array></value></param>
      <param><value><struct></struct></value></param>`);

  if (!leadId) throw new Error('Odoo create returned no lead id');

  try {
    await setLeadUtm(uid, apiKey, leadId, attribution);
  } catch (err) {
    console.error(`Odoo lead ${leadId} created but UTM fields not set:`, err.message);
  }
  return leadId;
}

// --------------------------------------------------------------- Email ----

async function sendNotificationEmail({ name, email, phone, location, callTime, message, attribution = {} }, odooResult) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY env variable not set');

  const when = new Date().toLocaleString('en-NZ', { timeZone: 'Pacific/Auckland' });
  const crmLine = odooResult.ok
    ? `Odoo CRM lead #${odooResult.leadId} created.`
    : `Odoo CRM lead NOT created: ${odooResult.error}`;

  const row = (label, value) =>
    `<tr><td style="padding:6px 12px 6px 0;color:#555;white-space:nowrap">${label}</td><td style="padding:6px 0"><strong>${esc(value) || '-'}</strong></td></tr>`;

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#111;max-width:560px">
      <h2 style="margin:0 0 12px">New Resiguard enquiry</h2>
      <table style="border-collapse:collapse">
        ${row('Name', name)}
        ${row('Email', email)}
        ${row('Phone', phone)}
        ${row('Best time to call', callTime)}
        ${row('Location', location)}
        ${row('Received', when)}
        ${attributionLines(attribution).map(([label, value]) => row(label, value)).join('')}
      </table>
      ${message ? `<h3 style="margin:16px 0 6px;font-size:15px">Message</h3><p style="margin:0;white-space:pre-wrap;background:#f5f5f5;padding:10px 12px;border-radius:6px">${esc(message)}</p>` : ''}
      <p style="margin:16px 0 0;color:#555;font-size:13px">${esc(crmLine)}</p>
      <p style="margin:4px 0 0;color:#555;font-size:13px">Reply to this email to respond to the customer directly.</p>
    </div>`;

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: NOTIFY_FROM,
      to: NOTIFY_TO.split(',').map((s) => s.trim()).filter(Boolean),
      reply_to: email,
      subject: `Resiguard enquiry: ${name}${location ? ` (${location})` : ''}`,
      html,
    }),
  });

  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Resend ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = await res.json();
  return data.id;
}

// ------------------------------------------------------------- Handler ----

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { name, email, location, phone, callTime, message, attribution } = req.body || {};
  if (!name || !email || !phone) {
    return res.status(400).json({ error: 'Name, email and phone are required' });
  }
  const CALL_TIMES = ['Morning', 'Afternoon', 'Evening', 'Any time'];
  const lead = {
    name, email, phone, location,
    callTime: CALL_TIMES.includes(callTime) ? callTime : '',
    message: typeof message === 'string' ? message.trim().slice(0, 2000) : '',
    attribution: cleanAttribution(attribution),
  };

  // 1. Odoo CRM
  let odoo = { ok: false, error: '' };
  try {
    const leadId = await createOdooLead(lead);
    odoo = { ok: true, leadId };
    console.log(`Odoo lead created. id=${leadId} name=${name} email=${email}`);
  } catch (err) {
    odoo.error = err.message;
    console.error('Odoo lead failed:', err.message);
  }

  // 2. Email copy - attempted regardless of the Odoo outcome
  let mail = { ok: false, error: '' };
  try {
    const id = await sendNotificationEmail(lead, odoo);
    mail = { ok: true, id };
    console.log(`Notification email sent. id=${id} to=${NOTIFY_TO}`);
  } catch (err) {
    mail.error = err.message;
    console.error('Notification email failed:', err.message);
  }

  if (!odoo.ok && !mail.ok) {
    // Nothing captured the enquiry. Tell the visitor so they use the fallback email.
    console.error(`ENQUIRY LOST - name=${name} email=${email} phone=${phone} location=${location}`);
    return res.status(502).json({ success: false, error: 'Unable to record enquiry' });
  }

  return res.status(200).json({
    success: true,
    crm: odoo.ok,
    email: mail.ok,
    ...(odoo.ok ? { leadId: odoo.leadId } : {}),
  });
};
