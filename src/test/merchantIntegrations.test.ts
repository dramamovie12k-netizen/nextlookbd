// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handle as dispatch, verifySteadfast, checkSteadfastInvoice } from '../../server/integrations/send-to-courier';
import { handle as ratio, normalizeCourierRatio } from '../../server/integrations/check-courier-ratio';
import { handle as facebook } from '../../server/integrations/fb-conversions-api';
import { handle as tiktok } from '../../server/integrations/tiktok-events-api';
import type { Env } from '../../server/core';

const orderId = '12d2cc9c-cea4-4b64-a716-464292133e80';
const order = { id: orderId, status: 'confirmed', customer_name: 'Customer fixture',
  customer_phone: '01700000001', customer_address: 'Test address', total_amount: 500 };
const settings = [
  { setting_key: 'steadfast_api_key', setting_value: 'test-key' },
  { setting_key: 'steadfast_secret_key', setting_value: 'test-secret' },
];
function input(body: object) {
  return new Request('https://shop.example/api/functions/test', { method: 'POST', body: JSON.stringify(body) });
}
function fixture(rows = settings, stored: typeof order & { logged?: boolean; courier_id?: string; courier_consignment_id?: string } = order) {
  const batch = vi.fn().mockResolvedValue([{ meta: { changes: 1 } }, { meta: { changes: 1 } }]);
  const prepare = vi.fn((sql: string) => ({
    bind: (...values: unknown[]) => ({
      sql, values,
      first: async () => sql.includes('INSERT INTO request_limits') ? { attempts: 1 }
        : sql.includes('FROM orders') ? stored : { setting_value: 'ratio-fixture' },
      all: async () => ({ results: rows }),
      run: async () => ({ success: true }),
    }),
    all: async () => ({ results: rows }),
  }));
  return { env: { DB: { prepare, batch } } as unknown as Env, prepare, batch };
}
afterEach(() => vi.unstubAllGlobals());

describe('Steadfast connection check', () => {
  it('only reads the balance and never exposes it or books an order', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 200, current_balance: 0 }));
    vi.stubGlobal('fetch', fetch);
    const { env, batch } = fixture();
    const response = await verifySteadfast(input({ orderId }), env);
    expect(await response.json()).toEqual({ success: true });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith('https://portal.packzy.com/api/v1/get_balance',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }));
    expect(batch).not.toHaveBeenCalled();
  });

  it('accepts a numeric balance without a redundant status field', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ current_balance: '0.00' })));
    const response = await verifySteadfast(input({}), fixture().env);
    expect(await response.json()).toEqual({ success: true });
  });

  it.each([
    [Response.json({ status: 401, message: 'private' }), 422, '401'],
    [Response.json({ status: 429 }), 429, 'সীমা'],
    [new Response('<html>private</html>', { status: 502 }), 503, '502'],
    [Response.json({ current_balance: '' }), 503, 'ব্যালেন্স'],
  ] as const)('handles response %# without leaking upstream data', async (response, status, text) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(verifySteadfast(input({}), fixture().env)).rejects.toMatchObject({
      status, message: expect.stringContaining(text),
    });
  });

  it('reports rejected credentials without retrying', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    await expect(verifySteadfast(input({}), fixture().env)).rejects.toMatchObject({ status: 422 });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('Steadfast invoices', () => {
  it('does not query the merchant for an unsent order', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await checkSteadfastInvoice(input({ orderId }), fixture().env);
    expect(await result.json()).toMatchObject({ ready: true, invoice: '12D2CC9C' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('blocks a cancelled order without contacting Steadfast', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { env } = fixture(settings, { ...order, status: 'cancelled', courier_consignment_id: '' });
    const result = await checkSteadfastInvoice(input({ orderId }), env);
    expect(await result.json()).toMatchObject({ ready: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([['', 'status_by_invoice/12D2CC9C'], ['123', 'status_by_cid/123']])('checks the stored reference %s', async (cid, route) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 200, delivery_status: 'pending' }));
    vi.stubGlobal('fetch', fetch);
    const { env, batch } = fixture(settings, { ...order, logged: true, courier_consignment_id: cid });
    const response = await checkSteadfastInvoice(input({ orderId, invoice: 'OTHER' }), env);
    expect(await response.json()).toMatchObject({ message: expect.stringContaining('pending') });
    expect(fetch).toHaveBeenCalledWith('https://portal.packzy.com/api/v1/' + route, expect.objectContaining({ method: 'GET' }));
    expect(batch).not.toHaveBeenCalled();
  });

  it('does not change booking state on invoice HTTP 401', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>', { status: 401 })));
    const { env, prepare } = fixture(settings, { ...order, logged: true, courier_consignment_id: '' });
    await expect(checkSteadfastInvoice(input({ orderId }), env)).rejects.toMatchObject({ status: 409 });
    expect(prepare.mock.calls.some(([sql]) => sql.includes('checkout_guards'))).toBe(false);
  });

  it('does not resubmit a duplicate invoice', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ status: 422, errors: { invoice: ['already taken'] } })));
    const { env, prepare } = fixture();
    await expect(dispatch(input({ orderId, courier: 'steadfast' }), env)).rejects.toMatchObject({ status: 409 });
    expect(prepare.mock.calls.some(([sql]) => sql.includes('checkout_guards'))).toBe(false);
  });
});

describe('courier dispatch', () => {
  it('uses the D1 order amount and writes courier status and log only after confirmation', async () => {
    const { env, batch } = fixture();
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 200, consignment: { consignment_id: 123, tracking_code: 'TEST' } }));
    vi.stubGlobal('fetch', fetch);
    const result = await dispatch(input({ orderId, courier: 'steadfast', codAmount: 1, recipientName: 'Ignored' }), env);
    expect(result.status).toBe(200);
    expect(fetch).toHaveBeenCalledWith('https://portal.packzy.com/api/v1/create_order', expect.objectContaining({
      method: 'POST', redirect: 'manual',
      headers: expect.objectContaining({ 'Api-Key': 'test-key', 'Secret-Key': 'test-secret', Accept: 'application/json' }),
    }));
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ invoice: '12D2CC9C', cod_amount: 500, recipient_name: 'Customer fixture' });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0][0]).toHaveLength(2);
  });

  it('never follows a booking redirect or saves a redirected response', async () => {
    const { env, batch } = fixture();
    const fetch = vi.fn().mockResolvedValue(Response.redirect('https://other.example/', 307));
    vi.stubGlobal('fetch', fetch);
    await expect(dispatch(input({ orderId, courier: 'steadfast' }), env)).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://portal.packzy.com/api/v1/create_order',
      expect.objectContaining({ redirect: 'manual' }));
    expect(batch).not.toHaveBeenCalled();
  });

  it.each([401, 403, 404, 405, 413, 415, 422, 429, 502])('handles Steadfast HTTP %i without resubmitting', async status => {
    const { env, prepare, batch } = fixture();
    const response = status === 422 ? Response.json({ status }) : new Response('Gateway', { status });
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    await expect(dispatch(input({ orderId, courier: 'steadfast' }), env))
      .rejects.toMatchObject({ status: status === 502 ? 502 : 422 });
    expect(prepare.mock.calls.some(([sql]) => sql.includes('checkout_guards'))).toBe(false);
    expect(batch).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not retry or lock on connection loss', async () => {
    const { env, prepare, batch } = fixture();
    const fetch = vi.fn().mockRejectedValue(new TypeError('connection lost'));
    vi.stubGlobal('fetch', fetch);
    await expect(dispatch(input({ orderId, courier: 'steadfast' }), env)).rejects.toMatchObject({ status: 502 });
    expect(prepare.mock.calls.some(([sql]) => sql.includes('checkout_guards'))).toBe(false);
    expect(batch).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not mark unconfirmed shipments as sent or issue duplicate bookings', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 200, consignment: {} }));
    vi.stubGlobal('fetch', fetch);
    const { env, batch } = fixture();
    await expect(dispatch(input({ orderId, courier: 'steadfast' }), env)).rejects.toMatchObject({ status: 502 });
    expect(batch).not.toHaveBeenCalled();
    await expect(dispatch(input({ orderId, courier: 'steadfast' }), fixture(settings, { ...order, logged: true }).env))
      .rejects.toMatchObject({ status: 409 });
    expect(fetch).toHaveBeenCalledOnce();
    await expect(dispatch(input({ orderId, courier: 'pathao' }), env)).rejects.toMatchObject({ status: 400 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('uses the same invoice after a failure without reserving it in D1', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(
      Response.json({ status: 200, consignment: { consignment_id: 45, tracking_code: 'OK' } }));
    vi.stubGlobal('fetch', fetch);
    const { env, prepare } = fixture();
    const request = () => dispatch(input({ orderId, courier: 'steadfast' }), env);
    await expect(request()).rejects.toMatchObject({ status: 502 });
    expect(fetch).toHaveBeenCalledOnce();
    expect((await request()).status).toBe(200);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body).invoice)).toEqual(['12D2CC9C','12D2CC9C']);
    expect(prepare.mock.calls.some(([sql]) => sql.includes('checkout_guards'))).toBe(false);
  });

  it('returns the stored confirmation without a second booking', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { env } = fixture(settings, { ...order, courier_id: 'steadfast', courier_consignment_id: '45' });
    const response = await dispatch(input({ orderId, courier: 'steadfast' }), env);
    expect(await response.json()).toMatchObject({ success: true, consignmentId: '45' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('passes the selected Pathao city, zone and configured store', async () => {
    const config = ['client_id', 'client_secret', 'username', 'password', 'store_id'].map(field => ({
      setting_key: 'pathao_' + field, setting_value: field === 'store_id' ? '123' : 'test-only',
    }));
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ access_token: 'fixture-token' }))
      .mockResolvedValueOnce(Response.json({ data: { consignment_id: 'ABC123' } }));
    vi.stubGlobal('fetch', fetch);
    const response = await dispatch(input({ orderId, courier: 'pathao', pathaoCityId: 8, pathaoZoneId: 991 }), fixture(config).env);
    expect(response.status).toBe(200);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({
      store_id: 123, recipient_city: 8, recipient_zone: 991, amount_to_collect: 500,
    });
  });
});

describe('courier ratio', () => {
  it('normalizes flat and nested reports without presenting a provider failure as zero deliveries', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ status: 200, data: { total: 10, success: 8, cancel: 2,
      couriers: [{ name: 'Steadfast', total: 10, success: 8, cancel: 2 }] } }));
    vi.stubGlobal('fetch', fetch);
    const response = await ratio(input({ phone: '+8801700000001' }), fixture().env);
    const result = await response.json() as { data: ReturnType<typeof normalizeCourierRatio> };
    expect(result.data.summary).toMatchObject({ total_parcel: 10, success_ratio: 80 });
    expect(result.data.couriers[0].success_parcel).toBe(8);
    expect(normalizeCourierRatio({ data: { summary: { total_parcel: 4, success_parcel: 2 }, redx: { total_parcel: 4 } } }).couriers[0].name).toBe('redx');
    expect(() => normalizeCourierRatio({ message: 'error' })).toThrow('no usable delivery history');
    await expect(ratio(input({ phone: '123' }), fixture().env)).rejects.toMatchObject({ status: 400 });
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe('pixel provider responses', () => {
  it('requires provider confirmation and preserves the event ID', async () => {
    const config = ['fb', 'tiktok'].flatMap(provider => [
      { setting_key: provider + '_pixel_enabled', setting_value: 'true' },
      { setting_key: provider + '_pixel_id', setting_value: '123' },
      { setting_key: provider + '_pixel_access_token', setting_value: 'test-only' },
    ]);
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ events_received: 0 }))
      .mockResolvedValueOnce(Response.json({ events_received: 1 }))
      .mockResolvedValueOnce(Response.json({ code: 1 }))
      .mockResolvedValueOnce(Response.json({ code: 0 }));
    vi.stubGlobal('fetch', fetch);
    const event = { event_name: 'ViewContent', event_id: 'test-event' };
    const { env } = fixture(config);
    expect((await facebook(input(event), env)).status).toBe(502);
    expect((await facebook(input(event), env)).status).toBe(200);
    expect((await tiktok(input(event), env)).status).toBe(502);
    expect((await tiktok(input(event), env)).status).toBe(200);
    for (const [, options] of fetch.mock.calls) expect(JSON.parse(options.body).data[0].event_id).toBe('test-event');
  });
});
