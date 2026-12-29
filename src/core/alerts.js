/**
 * Core alert logic.
 *
 * Alerts are created / listed / deleted through TradingView's pricealerts REST API
 * (https://pricealerts.tradingview.com) using the desktop app's authenticated session.
 * Requests are sent as text/plain so the browser does not issue a CORS preflight that
 * the endpoint rejects. The create/delete bodies must be wrapped in a `payload` object.
 */
import { evaluate, evaluateAsync, safeString, requireFinite } from '../connection.js';
import { symbolSearch } from './chart.js';

// Map the tool's friendly condition names to TradingView's alert condition types.
const CONDITION_TYPE_MAP = {
  crossing: 'cross', cross: 'cross',
  greater_than: 'greater', greater: 'greater', above: 'greater', '>': 'greater',
  less_than: 'less', less: 'less', below: 'less', '<': 'less',
};

// TradingView's search must return exactly this EXCHANGE:SYMBOL before an alert is made for it.
async function checkSymbol(symbol, search) {
  const wanted = String(symbol).trim().toUpperCase();
  const m = /^([A-Z0-9_]+):([A-Z0-9_.!&\-/]+)$/.exec(wanted);
  if (!m) throw new Error(`symbol must be EXCHANGE:SYMBOL (e.g. NASDAQ:AAPL), got: ${symbol}`);
  const [, exchange, ticker] = m;
  // The exchange shown is not always the one in the symbol (prefix BCBA, exchange BYMA), so only
  // the result's exchange id is compared. The search lists only the first few hits: retry with the full name.
  const same = (r) => r.symbol.toUpperCase() === ticker && String(r.exchange_id).toUpperCase() === exchange;
  let found = false;
  for (const query of [ticker, wanted]) {
    const { results } = await search({ query, withIds: true });
    if ((found = results.some(same))) break;
  }
  if (!found) throw new Error(`Symbol ${wanted} was not found by TradingView symbol search; no alert was created.`);
  return wanted;
}

export async function create({ condition, price, message, expiration_days, symbol, _deps } = {}) {
  const run = _deps?.evaluate || evaluate;
  // null would coerce to 0 in requireFinite (pinned by a test), so reject it here.
  const p = price === null ? NaN : requireFinite(price, 'price');
  if (!(p > 0)) throw new Error(`price must be a number greater than 0, got: ${price}`);
  // Default 30 days matches TradingView's own UI default. Stop-loss alerts placed by the
  // stock-screening sync need to outlive a 30-day hold, so callers may pass a longer horizon.
  const days = Number.isFinite(Number(expiration_days)) && Number(expiration_days) > 0
    ? Number(expiration_days) : 30;
  const key = String(condition === undefined ? 'crossing' : condition).trim().toLowerCase();
  if (!Object.hasOwn(CONDITION_TYPE_MAP, key)) {
    throw new Error(`Unknown condition: "${condition}". Use crossing, greater_than or less_than.`);
  }
  const condType = CONDITION_TYPE_MAP[key];
  const wanted = symbol === undefined || symbol === null ? null
    : await checkSymbol(symbol, _deps?.symbolSearch || symbolSearch);

  return run(`
    (function() {
      try {
        ${wanted ? `var sym = ${safeString(wanted)};` : `var ms = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget.model().mainSeries();
        var sym = (ms.proSymbol && ms.proSymbol()) || (ms.symbol && ms.symbol());`}
        if (!sym) return { success: false, error: 'Could not read current chart symbol from TradingView' };
        var price = ${JSON.stringify(p)};
        var condType = ${safeString(condType)};
        var msg = ${safeString(message || '')};
        if (!msg) {
          var verb = condType === 'greater' ? 'above' : (condType === 'less' ? 'below' : 'crossing');
          msg = sym.split(':').pop() + ' ' + verb + ' ' + price;
        }
        var cond = { type: condType, frequency: 'on_first_fire', series: [{ type: 'barset' }, { type: 'value', value: price }], resolution: '1' };
        var payload = {
          conditions: [cond],
          symbol: '={"symbol":"' + sym + '"}',
          resolution: '1',
          message: msg,
          sound_file: 'alert/fired', sound_duration: 0,
          popup: true, auto_deactivate: true,
          email: false, sms_over_email: false, mobile_push: true,
          web_hook: null, name: null,
          expiration: new Date(Date.now() + ${JSON.stringify(days)} * 24 * 3600 * 1000).toISOString(),
          active: true, ignore_warnings: true
        };
        var x = new XMLHttpRequest();
        x.open('POST', 'https://pricealerts.tradingview.com/create_alert', false);
        x.withCredentials = true;
        x.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
        x.send(JSON.stringify({ payload: payload }));
        var data = {};
        try { data = JSON.parse(x.responseText); } catch (e) {}
        if (data.s === 'ok') {
          return { success: true, source: 'internal_api', symbol: sym, price: price, condition: condType, message: msg, alert_id: (data.r && data.r.alert_id) || null };
        }
        return { success: false, source: 'internal_api', error: (data.err && data.err.code) || data.errmsg || ('HTTP ' + x.status), response: (x.responseText || '').slice(0, 200) };
      } catch (e) {
        return { success: false, source: 'internal_api', error: e.message };
      }
    })()
  `);
}

// Narrow or summarize a full list. With no options the result is returned untouched.
export function filterAlerts(result, { symbol, active_only, message_contains, summary } = {}) {
  const filtering = symbol || active_only || message_contains;
  if (result.success === false || !(filtering || summary)) return result;
  // "NASDAQ:AAPL" must match exactly; a bare "AAPL" matches any exchange.
  const want = symbol && String(symbol).trim().toUpperCase();
  const alerts = result.alerts.filter((a) => {
    const sym = String(a.symbol).toUpperCase();
    if (want && sym !== want && !(!want.includes(':') && sym.split(':').pop() === want)) return false;
    if (active_only && !a.active) return false;
    if (message_contains && !String(a.message ?? '').toLowerCase().includes(String(message_contains).toLowerCase())) return false;
    return true;
  });
  const out = { ...result, alert_count: alerts.length, total_count: result.alerts.length, alerts };
  if (!summary) return out;
  const by_symbol = {};
  for (const a of alerts) by_symbol[a.symbol] = (by_symbol[a.symbol] || 0) + 1;
  const { alerts: _omitted, ...rest } = out;
  return {
    ...rest,
    active_count: alerts.filter((a) => a.active).length,
    fired_count: alerts.filter((a) => a.last_fired).length,
    by_symbol,
  };
}

export async function list({ _deps } = {}) {
  const runAsync = _deps?.evaluateAsync || evaluateAsync;
  // Use pricealerts REST API — returns structured data with alert_id, symbol, price, conditions
  const result = await runAsync(`
    fetch('https://pricealerts.tradingview.com/list_alerts', { credentials: 'include' })
      .then(function(r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function(data) {
        if (data.s !== 'ok' || !Array.isArray(data.r)) return { alerts: [], error: data.errmsg || 'Unexpected response' };
        // A row may lack a symbol, but one without an id means the list cannot be trusted.
        if (!data.r.every(function(a) { return a && Number.isSafeInteger(a.alert_id) && a.alert_id > 0; })) {
          return { alerts: [], error: 'Unexpected response: an alert has no valid alert_id' };
        }
        return {
          alerts: data.r.map(function(a) {
            var sym = '';
            try { sym = JSON.parse(a.symbol.replace(/^=/, '')).symbol || a.symbol; } catch(e) { sym = a.symbol; }
            return {
              alert_id: a.alert_id,
              symbol: sym,
              type: a.type,
              message: a.message,
              active: a.active,
              condition: a.condition,
              resolution: a.resolution,
              created: a.create_time,
              last_fired: a.last_fire_time,
              expiration: a.expiration,
            };
          })
        };
      })
      .catch(function(e) { return { alerts: [], error: (e && e.message) || 'Could not read the alert list' }; })
  `);
  if (result?.error !== undefined || !Array.isArray(result?.alerts)) {
    const error = String(result?.error || 'Could not read the alert list');
    return { success: false, alert_count: 0, source: 'internal_api', alerts: [], error };
  }
  return { success: true, alert_count: result.alerts.length, source: 'internal_api', alerts: result.alerts };
}

// Deletes only the alerts named by id. There is deliberately no "delete all": the list can change
// between counting it and deleting, and a wrong list read once cost every alert on the account.
export async function deleteAlerts({ delete_all, alert_ids, alert_id, _deps } = {}) {
  const run = _deps?.evaluate || evaluate;
  const refuse = (why) => ({ success: false, source: 'internal_api', error: `${why} Nothing was deleted.` });
  if (delete_all !== undefined && delete_all !== false) {
    return refuse('Deleting all alerts is not supported: list the alerts, then delete them by id.');
  }
  if (alert_ids !== undefined && !Array.isArray(alert_ids)) return refuse('alert_ids must be an array of alert ids.');
  const given = [...(alert_ids || []), ...(alert_id === undefined ? [] : [alert_id])];
  if (!given.length) return refuse('Provide alert_id or alert_ids.');
  if (!given.every((id) => Number.isSafeInteger(id) && id > 0)) return refuse('Every alert id must be a positive integer.');
  const ids = [...new Set(given)];

  const result = await run(`
    (function() {
      try {
        var x = new XMLHttpRequest();
        x.open('POST', 'https://pricealerts.tradingview.com/delete_alerts', false);
        x.withCredentials = true;
        x.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
        x.send(JSON.stringify({ payload: { alert_ids: ${JSON.stringify(ids)} } }));
        var data = {}; try { data = JSON.parse(x.responseText); } catch (e) {}
        return { ok: data.s === 'ok', status: x.status, response: (x.responseText || '').slice(0, 200) };
      } catch (e) { return { ok: false, error: e.message }; }
    })()
  `);
  if (result && result.ok) {
    return { success: true, source: 'internal_api', deleted_count: ids.length, alert_ids: ids };
  }
  return { success: false, source: 'internal_api', alert_ids: ids, error: (result && (result.error || result.response)) || 'delete failed' };
}
