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

// Confirmation sent to the customer, from Mitch's mailbox so replies land in Outlook.
const CONFIRM_FROM = process.env.CONFIRM_FROM || 'Mitch Buckley - Resiguard <mitch@resiguard.co.nz>';
const CONFIRM_REPLY_TO = process.env.CONFIRM_REPLY_TO || 'mitch@resiguard.co.nz';

// Spam checks: a hidden "website" field people never see, and a minimum time
// between the page loading and the form being sent.
const MIN_FILL_MS = 3000;

// Packages a visitor can pick from the pricing section ("Select ..." buttons).
const PACKAGES = {
  Essentials: 'Essentials ($1,500)',
  Standard: 'Standard ($2,300)',
  Premium: 'Premium (quote on request)',
};

// Free guides (PDF), emailed to anyone who asks for one on the site. The water
// guide is also attached to every enquiry confirmation. Read from the deployed
// files (vercel.json includeFiles); falls back to the public URL if that fails.
const GUIDES = {
  water: {
    file: 'Resiguard-Firefighting-Water-Guide.pdf',
    title: 'Firefighting water guide',
    subject: 'Your guide: reducing your firefighting water tank - Resiguard',
    points: [
      'Rural homes without town water usually need 45,000 litres stored for the fire brigade.',
      'Under the Fire Service code (SNZ PAS 4509), a home with a sprinkler system to NZS 4517 needs 7,000 litres.',
      'How your council applies that varies. The back page shows where each council stands.',
    ],
    next: "Always confirm the final requirement with your council before you buy a tank. If you'd like us to check your council's rule or price a sprinkler design, just reply to this email or see our packages at",
  },
  sprinklers: {
    file: 'Resiguard-Home-Sprinkler-Guide.pdf',
    title: 'Home sprinkler guide',
    subject: 'Your home fire sprinkler guide - Resiguard',
    points: [
      'Sprinklers react to heat, not smoke, and only the ones closest to the fire open.',
      'A system for a single house is designed to NZS 4517. A qualified plumber installs it.',
      'Page 2 has a checklist of what to have ready before you talk to a designer.',
    ],
    next: "Got plans? Reply to this email with them and we'll tell you which design package fits. They start at $1,500 + GST, and you can compare them at",
  },
};
const guideUrl = (guide) => `https://www.resiguard.co.nz/downloads/${guide.file}`;
const guideBase64 = {};
function guideAttachment({ file }) {
  try {
    if (!guideBase64[file]) {
      guideBase64[file] = require('fs').readFileSync(require('path').join(process.cwd(), 'downloads', file)).toString('base64');
    }
    return { filename: file, content: guideBase64[file] };
  } catch (err) {
    console.error('Guide PDF not readable from disk, attaching by URL:', err.message);
    return { filename: file, path: guideUrl({ file }) };
  }
}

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

async function createOdooLead({ name, email, phone, location, contactMethod, callTime, message, pkg, guide, attribution = {} }) {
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
          <member><name>name</name><value><string>${esc(name || email)} - ${guide ? 'Resiguard guide download' : pkg ? `Resiguard ${esc(pkg.split(' (')[0])} package` : 'Resiguard Enquiry'}</string></value></member>
          <member><name>email_from</name><value><string>${esc(email)}</string></value></member>
          <member><name>phone</name><value><string>${esc(phone)}</string></value></member>
          <member><name>street</name><value><string>${esc(location)}</string></value></member>
          <member><name>description</name><value><string>Source: Resiguard landing page&#10;${guide ? `Requested: ${guide.title} (website download)&#10;` : ''}${pkg ? `Package selected: ${esc(pkg)}&#10;` : ''}Location: ${esc(location) || 'Not provided'}&#10;Phone: ${esc(phone) || 'Not provided'}&#10;Preferred contact: ${esc(contactMethod) || 'Not given'}&#10;Best time of day: ${esc(callTime) || 'Not given'}${message ? `&#10;&#10;Message:&#10;${esc(message).replace(/\r?\n/g, '&#10;')}&#10;` : ''}${attributionLines(attribution).map(([label, value]) => `&#10;${label}: ${esc(value)}`).join('')}</string></value></member>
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

async function sendNotificationEmail({ name, email, phone, location, contactMethod, callTime, message, pkg, guide, attribution = {} }, odooResult) {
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
      <h2 style="margin:0 0 12px">${guide ? `${guide.title} downloaded` : pkg ? `New package enquiry: ${esc(pkg)}` : 'New Resiguard enquiry'}</h2>
      <table style="border-collapse:collapse">
        ${pkg ? row('Package selected', pkg) : ''}
        ${row('Name', name)}
        ${row('Email', email)}
        ${row('Phone', phone)}
        ${row('Preferred contact', contactMethod)}
        ${row('Best time of day', callTime)}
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
      subject: `${guide ? 'Resiguard guide download' : pkg ? `Resiguard ${pkg.split(' (')[0]} package` : 'Resiguard enquiry'}: ${name || email}${location ? ` (${location})` : ''}`,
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

// ------------------------------------------------- Customer confirmation ----

const GUIDE_NOTE = "Building rurally without a town water supply? Our free guide is attached. It explains how a home sprinkler system can reduce the firefighting water tank your council asks for. (If your build is on town water, you can ignore it.)";

async function sendCustomerConfirmation({ name, email, contactMethod, callTime, message, pkg }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY env variable not set');

  const firstName = String(name).trim().split(/\s+/)[0];
  // Follow the customer's stated preference; say nothing about method if none given.
  const when = callTime && callTime !== 'Any time' ? `, in the ${callTime.toLowerCase()} if we can` : '';
  let contactLine = contactMethod === 'Phone'
    ? `Thanks for your enquiry. We've received it and will give you a call within one business day${when}.`
    : contactMethod === 'Email'
      ? "Thanks for your enquiry. We've received it and will reply by email within one business day."
      : "Thanks for your enquiry. We've received it and will be in touch within one business day.";
  const about = pkg ? `Thanks for choosing our ${pkg.split(' (')[0]} package.` : '';
  if (about) contactLine = contactLine.replace('Thanks for your enquiry. ', '');
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111;max-width:560px">
      <p>Hi ${esc(firstName)},</p>
      ${about ? `<p>${esc(about)}</p>` : ''}
      <p>${esc(contactLine)}</p>
      <p><strong>What happens next</strong></p>
      <ol style="padding-left:20px;margin:0 0 12px">
        <li>We'll talk through your build, your water supply and which package suits.</li>
        <li>If you have plans, send them over by replying to this email and we'll give you a fixed price.</li>
        <li>Once you go ahead, we design the system to NZS 4517 and prepare your consent documents.</li>
      </ol>
      ${message ? `<p style="margin:16px 0 4px;color:#555;font-size:13px">Your message:</p><p style="margin:0;white-space:pre-wrap;background:#f5f5f5;padding:10px 12px;border-radius:6px">${esc(message)}</p>` : ''}
      <p style="margin-top:16px">${esc(GUIDE_NOTE)}</p>
      <p>Any questions in the meantime, just reply to this email.</p>
      <p>Mitch Buckley<br>Resiguard<br><a href="https://www.resiguard.co.nz" style="color:#2b8db3">resiguard.co.nz</a></p>
    </div>`;

  const text = [
    `Hi ${firstName},`, '',
    ...(about ? [about, ''] : []),
    contactLine, '',
    'What happens next:',
    "1. We'll talk through your build, your water supply and which package suits.",
    "2. If you have plans, send them over by replying to this email and we'll give you a fixed price.",
    '3. Once you go ahead, we design the system to NZS 4517 and prepare your consent documents.', '',
    GUIDE_NOTE, '',
    'Any questions in the meantime, just reply to this email.', '',
    'Mitch Buckley', 'Resiguard', 'https://www.resiguard.co.nz',
  ].join('\n');

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: CONFIRM_FROM,
      to: [email],
      reply_to: CONFIRM_REPLY_TO,
      subject: 'We got your enquiry - Resiguard',
      html,
      text,
      attachments: [guideAttachment(GUIDES.water)],
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Resend ${res.status}: ${detail.slice(0, 300)}`);
  }
  return (await res.json()).id;
}

// --------------------------------------------------------- Guide email ----

async function sendGuideEmail({ name, email, guide }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY env variable not set');

  const firstName = String(name || '').trim().split(/\s+/)[0] || 'there';
  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#111;max-width:560px">
      <p>Hi ${esc(firstName)},</p>
      <p>Thanks for downloading our guide. It's attached to this email, or you can <a href="${guideUrl(guide)}" style="color:#2b8db3">open it here</a>.</p>
      <p><strong>The short version</strong></p>
      <ul style="padding-left:20px;margin:0 0 12px">
        ${guide.points.map((p) => `<li>${esc(p)}</li>`).join('')}
      </ul>
      <p>${esc(guide.next)} <a href="https://www.resiguard.co.nz/#pricing" style="color:#2b8db3">resiguard.co.nz</a>.</p>
      <p>Mitch Buckley<br>Resiguard<br><a href="https://www.resiguard.co.nz" style="color:#2b8db3">resiguard.co.nz</a></p>
    </div>`;

  const text = [
    `Hi ${firstName},`, '',
    "Thanks for downloading our guide. It's attached to this email, or open it here:", guideUrl(guide), '',
    'The short version:',
    ...guide.points.map((p) => `- ${p}`), '',
    `${guide.next} https://www.resiguard.co.nz/#pricing`, '',
    'Mitch Buckley', 'Resiguard', 'https://www.resiguard.co.nz',
  ].join('\n');

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: CONFIRM_FROM,
      to: [email],
      reply_to: CONFIRM_REPLY_TO,
      subject: guide.subject,
      html,
      text,
      attachments: [guideAttachment(guide)],
    }),
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`Resend ${res.status}: ${detail.slice(0, 300)}`);
  }
  return (await res.json()).id;
}

// ------------------------------------------------------------- Handler ----

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const body = req.body || {};
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const name = str(body.name, 100);
  const email = str(body.email, 200);
  const phone = str(body.phone, 40);
  const location = str(body.location, 120);
  const { contactMethod, callTime, message, attribution } = body;

  // Spam: honeypot filled in, or sent faster than a person could fill the form.
  // Answer as if it worked so bots don't learn, but save nothing. Logged in full
  // so a real enquiry wrongly caught here can still be recovered from the logs.
  const elapsed = Number(body.elapsedMs);
  const honeypot = typeof body.website === 'string' && body.website.trim() !== '';
  const tooFast = body.elapsedMs !== undefined && (!Number.isFinite(elapsed) || elapsed < MIN_FILL_MS);
  if (honeypot || tooFast) {
    console.warn(`SPAM DROPPED (${honeypot ? 'honeypot' : `too fast: ${body.elapsedMs}ms`}) name=${name} email=${email} phone=${phone} location=${location}`);
    return res.status(200).json({ success: true });
  }

  // Guide downloads need a name and email. For enquiries, phone is optional only
  // when the customer chose to be contacted by email.
  const isGuide = body.type === 'guide';
  const phoneRequired = !isGuide && contactMethod !== 'Email';
  if (!name || !email || (phoneRequired && !phone) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: phoneRequired ? 'Name, email and phone are required' : 'Name and email are required' });
  }
  const CALL_TIMES = ['Morning', 'Afternoon', 'Evening', 'Any time'];
  const lead = {
    name, email, phone, location,
    contactMethod: ['Phone', 'Email'].includes(contactMethod) ? contactMethod : '',
    callTime: CALL_TIMES.includes(callTime) ? callTime : '',
    message: typeof message === 'string' ? message.trim().slice(0, 2000) : '',
    pkg: !isGuide && Object.prototype.hasOwnProperty.call(PACKAGES, body.package) ? PACKAGES[body.package] : '',
    guide: isGuide ? (body.guide === 'sprinklers' ? GUIDES.sprinklers : GUIDES.water) : null,
    attribution: cleanAttribution(attribution),
  };

  // 1. Odoo CRM
  let odoo = { ok: false, error: '' };
  try {
    const leadId = await createOdooLead(lead);
    odoo = { ok: true, leadId };
    console.log(`Odoo lead created. id=${leadId} name=${name} email=${email}${lead.pkg ? ` package=${lead.pkg}` : ''}${lead.guide ? ` (${lead.guide.title})` : ''}`);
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

  // 3. Confirmation to the customer - only once the enquiry is safely captured
  let confirm = { ok: false };
  if (odoo.ok || mail.ok) {
    try {
      const id = lead.guide ? await sendGuideEmail(lead) : await sendCustomerConfirmation(lead);
      confirm = { ok: true };
      console.log(`Customer confirmation sent. id=${id}`);
    } catch (err) {
      console.error('Customer confirmation failed:', err.message);
    }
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
    confirmation: confirm.ok,
    ...(odoo.ok ? { leadId: odoo.leadId } : {}),
  });
};
