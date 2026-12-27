import type { Response } from 'express';

/** CSV cell escaping shared by every admin export (payments + analytics). */
export function csvCell(v: unknown): string {
  const s = String(v ?? '');
  // Neutralise formula/CF-injection first (leading = + - @ TAB CR), then quote/escape.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\n\r]/.test(safe)) return '"' + safe.replace(/"/g, '""') + '"';
  return safe;
}

export function csvRow(values: unknown[]): string {
  return values.map(csvCell).join(',');
}

/** Serialize rows as CSV and send it. Accepts a bare array, a single object, or a
 *  paginated wrapper ({ data: [...] }). Returns null so route handlers can
 *  `return sendCsv(...)` without double-writing the body. */
export function sendCsv(payload: unknown, res: Response): null {
  let rows: unknown[] = [];
  if (Array.isArray(payload)) rows = payload;
  else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj.data)) rows = obj.data;
    else if (Array.isArray(obj.items)) rows = obj.items;
    else rows = [obj];
  }
  const keys = rows.length ? Object.keys(rows[0] as Record<string, unknown>) : [];
  const lines = [keys.join(','), ...rows.map((r) => csvRow(keys.map((k) => (r as Record<string, unknown>)[k])))];
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.send(lines.join('\n'));
  return null;
}
