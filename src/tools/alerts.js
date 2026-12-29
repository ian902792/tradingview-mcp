import { z } from 'zod';
import { jsonResult } from './_format.js';
import { booleanParam } from './_schema.js';
import * as core from '../core/alerts.js';

export function registerAlertTools(server) {
  server.tool('alert_create', 'Create a price alert via TradingView\'s alert API, on the given symbol or else the current chart symbol', {
    condition: z.string().describe('Alert condition: "crossing", "greater_than", or "less_than"'),
    price: z.coerce.number().describe('Price level for the alert'),
    message: z.string().optional().describe('Alert message'),
    expiration_days: z.coerce.number().optional().describe('Expire after N days (default 30)'),
    symbol: z.string().optional().describe('EXCHANGE:SYMBOL, e.g. NASDAQ:AAPL. When given, the chart is neither read nor changed'),
  }, async ({ condition, price, message, expiration_days, symbol }) => {
    try { return jsonResult(await core.create({ condition, price, message, expiration_days, symbol })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('alert_list', 'List alerts. Returns every alert unless filtered; the full list can be very large, so prefer summary or a filter', {
    symbol: z.string().optional().describe('Only this symbol: EXCHANGE:SYMBOL, or a bare ticker for any exchange'),
    active_only: booleanParam().optional().describe('Only active alerts'),
    message_contains: z.string().optional().describe('Only alerts whose message contains this text (case-insensitive)'),
    summary: booleanParam().optional().describe('Return only counts: total, per symbol, active and fired'),
  }, async (args) => {
    try { return jsonResult(core.filterAlerts(await core.list(), args)); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('alert_delete', 'Delete a specific alert by id, or all active alerts', {
    alert_id: z.coerce.number().optional().describe('Alert id to delete (from alert_list)'),
    delete_all: booleanParam().optional().describe('Delete all alerts (needs expected_count)'),
    expected_count: z.coerce.number().int().optional().describe('With delete_all: how many alerts you expect to delete (from alert_list). Any other count deletes nothing'),
  }, async ({ alert_id, delete_all, expected_count }) => {
    try { return jsonResult(await core.deleteAlerts({ alert_id, delete_all, expected_count })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
