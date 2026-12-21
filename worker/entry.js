// Site-specific wrapper around the shared template (worker/index.js stays byte-identical).
// It makes the Worker's responses match what Cloudflare Pages + the thomaswindow.com zone send today:
//  - Web Analytics beacon: the thomaswindow.com zone has Web Analytics auto-install on (site token in
//    CF_BEACON_TOKEN), which puts the beacon into every HTML page requested with Accept: text/html.
//    A Worker response may not get that injection, so the Worker adds the same beacon itself, and skips it
//    when the page already has one. Clear CF_BEACON_TOKEN to turn it off (e.g. if swap day shows the edge
//    also injecting it and pages carry two beacons).
//  - 307 -> 308: Pages answers every trailing-slash/pretty-URL redirect with a permanent 308.
//  - Content-Type: Pages sends .js as application/javascript.
//  - <anything>.html (except index.html): the dist has no such files and Pages answers them with 200 + the SPA
//    shell (canonical "/"), so the Worker does the same instead of the asset layer's /x.html -> /x/ redirect.
import template from './index.js';

const LEAD_SITE = 'thomaswindow';

function jsonResponse(body, status) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function leadKindFromValue(value) {
  const v = String(value || '').toLowerCase();
  if (!v) return null;
  if (v.includes('contact')) return 'contact';
  if (v.includes('booking') || v.includes('hero') || v.includes('quote')) return 'booking';
  return null;
}

function resolveLeadKind(url, payload) {
  const queryKind =
    leadKindFromValue(url.searchParams.get('formType')) ||
    leadKindFromValue(url.searchParams.get('form_type')) ||
    leadKindFromValue(url.searchParams.get('form')) ||
    leadKindFromValue(url.searchParams.get('type'));
  if (queryKind) return queryKind;
  if (payload && typeof payload === 'object') {
    return (
      leadKindFromValue(payload.formType) ||
      leadKindFromValue(payload.form_type) ||
      leadKindFromValue(payload.kind) ||
      leadKindFromValue(payload.type)
    );
  }
  return null;
}

async function handleLeads(request, env) {
  if (request.method !== 'POST') {
    return jsonResponse({ status: 'error', message: 'Method not allowed' }, 405);
  }
  if (!env.WEBSITE_LEADS) {
    return jsonResponse({ status: 'error', message: 'Lead service is not configured' }, 502);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ status: 'error', message: 'Invalid JSON body' }, 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return jsonResponse({ status: 'error', message: 'Invalid lead payload' }, 400);
  }

  const url = new URL(request.url);
  const kind = resolveLeadKind(url, payload);
  if (!kind) {
    return jsonResponse({ status: 'error', message: 'Unknown form type' }, 400);
  }

  const headers = new Headers();
  headers.set('Content-Type', 'application/json');
  const ip =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For') ||
    request.headers.get('X-Real-IP');
  if (ip) {
    headers.set('CF-Connecting-IP', ip);
    headers.set('X-Forwarded-For', ip);
    headers.set('X-Real-IP', ip);
  }
  const userAgent = request.headers.get('User-Agent');
  if (userAgent) headers.set('User-Agent', userAgent);
  const referer = request.headers.get('Referer');
  if (referer) headers.set('Referer', referer);

  let upstream;
  try {
    upstream = await env.WEBSITE_LEADS.fetch(
      `https://website-leads/v1/leads/${LEAD_SITE}/${kind}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      },
    );
  } catch (err) {
    console.error('website-leads fetch failed', err);
    return jsonResponse({ status: 'error', message: 'Lead service unavailable' }, 502);
  }

  const text = await upstream.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (data && typeof data === 'object') {
    if (upstream.ok && data.status == null) data = { ...data, status: 'success' };
    if (!upstream.ok && data.status == null) data = { ...data, status: 'error' };
    return jsonResponse(data, upstream.status);
  }

  return jsonResponse(
    {
      status: upstream.ok ? 'success' : 'error',
      message: text || (upstream.ok ? 'Lead accepted' : 'Lead submission failed'),
    },
    upstream.status,
  );
}

export default {
  async fetch(request, env, ctx) {
    const incoming = new URL(request.url);
    if (incoming.pathname === '/api/leads' || incoming.pathname === '/api/leads/') {
      return handleLeads(request, env);
    }

    const u = new URL(request.url);
    const aliases = (env.ALIAS_HOSTS || '').split(',').map((h) => h.trim().toLowerCase());
    if (u.protocol === 'https:' && !aliases.includes(u.hostname.toLowerCase()) &&
        u.pathname.endsWith('.html') && !u.pathname.endsWith('/index.html')) {
      u.pathname = '/__spa-shell__'; // no such asset -> not_found_handling serves index.html with 200
      request = new Request(u, request);
    }
    let res = await template.fetch(request, env, ctx);

    res = res.status === 307
      ? new Response(null, { status: 308, headers: res.headers })
      : new Response(res.body, res);

    const type = res.headers.get('Content-Type') || '';
    if (type.startsWith('text/javascript')) {
      res.headers.set('Content-Type', type.replace('text/javascript', 'application/javascript'));
    }

    const accept = request.headers.get('Accept') || '';
    if (env.CF_BEACON_TOKEN && res.status === 200 && type.startsWith('text/html') && accept.includes('text/html')) {
      const tag =
        `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" ` +
        `data-cf-beacon='{"token":"${env.CF_BEACON_TOKEN}","spa":true}'></script>`;
      let seen = false;
      res = new HTMLRewriter()
        .on('script[src*="cloudflareinsights.com"]', { element() { seen = true; } })
        .on('body', {
          element(el) {
            el.onEndTag((end) => { if (!seen) end.before(tag, { html: true }); });
          },
        })
        .transform(res);
    }
    return res;
  },
};
