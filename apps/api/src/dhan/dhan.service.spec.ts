import { describe, expect, it, vi } from 'vitest';
import { DhanService, TOKEN_MIN_INTERVAL_MS, totpCode } from './dhan.service';

/**
 * The real-money layer with the broker faked. Nothing here talks to Dhan.
 * What is being protected: no real order without both locks, an open position can always be
 * exited, the daily loss limit stops entries only, and a failed stop or login is announced.
 */

type Row = Record<string, any>;

function fakePrisma(cell: Row | null) {
  const positions: Row[] = [];
  const daily: Row[] = [];
  let token: Row | null = null;
  return {
    _positions: positions,
    _setToken: (t: Row | null) => (token = t),
    activeConfiguration: { findUnique: vi.fn(async () => cell) },
    dhanPosition: {
      findMany: vi.fn(async ({ where }: any) => positions.filter((p) => !where?.status || p.status === where.status)),
      findFirst: vi.fn(async ({ where }: any) =>
        positions.find((p) => p.signalId === where.signalId && p.status === where.status) ?? null,
      ),
      count: vi.fn(async () => positions.filter((p) => p.status === 'OPEN' && p.orderId).length),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const i = positions.findIndex((p) => p.signalId === where.signalId);
        if (i >= 0) positions[i] = { ...positions[i], ...update };
        else positions.push({ ...create });
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        for (const p of positions) if (p.signalId === where.signalId && p.status === where.status) Object.assign(p, data);
      }),
    },
    dhanDailyState: {
      findUnique: vi.fn(async ({ where }: any) => daily.find((d) => d.dayKey === where.dayKey) ?? null),
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const i = daily.findIndex((d) => d.dayKey === where.dayKey);
        if (i >= 0) daily[i] = { ...daily[i], ...update };
        else daily.push({ ...create });
      }),
    },
    dhanToken: {
      findUnique: vi.fn(async () => token),
      upsert: vi.fn(async ({ create }: any) => {
        token = { ...create };
      }),
      deleteMany: vi.fn(async () => {
        token = null;
      }),
    },
  };
}

/** A broker that fills market orders at `fill` and reports stop orders as `stopStatus`. */
function fakeBroker(
  opts: { fill?: number; stopStatus?: string; foreverStatus?: string; holdings?: Row[] | 'unreadable'; positions?: Row[] } = {},
) {
  const calls: Array<{ method: string; url: string; body?: any }> = [];
  const orders = new Map<string, Row>();
  const forever: Row[] = []; // Forever orders: the stops that stay at the broker overnight
  let n = 0;
  return {
    calls,
    orders,
    forever,
    post: vi.fn(async (url: string, body?: any) => {
      calls.push({ method: 'POST', url, body });
      if (url.includes('generateAccessToken')) throw new Error('auth endpoint not expected in this test');
      if (url.endsWith('/forever/orders')) {
        const fid = `F${++n}`;
        forever.push({ orderId: fid, orderStatus: opts.foreverStatus ?? 'CONFIRM' });
        return { data: { orderId: fid } };
      }
      const id = `${body.orderType === 'STOP_LOSS' ? 'S' : 'M'}${++n}`;
      orders.set(
        id,
        body.orderType === 'STOP_LOSS'
          ? { orderStatus: opts.stopStatus ?? 'PENDING' }
          : { orderStatus: 'TRADED', averageTradedPrice: opts.fill ?? 100 },
      );
      return { data: { orderId: id } };
    }),
    get: vi.fn(async (url: string) => {
      calls.push({ method: 'GET', url });
      if (url.endsWith('/positions')) return { data: opts.positions ?? [] };
      if (url.endsWith('/forever/orders')) return { data: forever };
      if (url.endsWith('/holdings')) {
        if (opts.holdings === 'unreadable') throw new Error('holdings not readable');
        return { data: opts.holdings ?? [] };
      }
      return { data: orders.get(url.split('/').pop() as string) ?? {} };
    }),
    delete: vi.fn(async (url: string) => {
      calls.push({ method: 'DELETE', url });
      const id = url.split('/').pop() as string;
      const resting = forever.find((f) => f.orderId === id);
      if (url.includes('/forever/orders/')) {
        if (resting?.orderStatus === 'TRADED') throw new Error('already traded');
        if (resting) resting.orderStatus = 'CANCELLED';
        return { data: {} };
      }
      orders.set(id, { orderStatus: 'CANCELLED' });
      return { data: {} };
    }),
  };
}

const PROVEN_ON = { liveEnabled: true, status: 'PROVEN', stock: { dhanSecurityId: '3812' } };

function build(env: Record<string, string>, cell: Row | null = PROVEN_ON, broker = fakeBroker()) {
  const config = { get: (k: string) => env[k] };
  const telegram = { sendAlert: vi.fn(async () => true) };
  const prisma = fakePrisma(cell);
  const svc = new DhanService(config as any, telegram as any, prisma as any);
  (svc as any).http = broker;
  (svc as any).sleep = async () => undefined;
  return { svc, telegram, prisma, broker };
}

const LIVE = { DHAN_TRADING_MODE: 'live', DHAN_CLIENT_ID: 'C1', DHAN_ACCESS_TOKEN: 'manual-token' };
const ENTRY = {
  signalId: 7,
  stockId: 1,
  symbol: 'ZEEL',
  signalType: 'BUY',
  strategyName: 'MACD_Zero',
  entryPrice: 100,
  stopLoss: 98,
  holdDuration: 'INTRADAY',
};
const orderPosts = (b: ReturnType<typeof fakeBroker>) =>
  b.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/orders') && !c.url.endsWith('/forever/orders'));
const foreverPosts = (b: ReturnType<typeof fakeBroker>) => b.calls.filter((c) => c.method === 'POST' && c.url.endsWith('/forever/orders'));

describe('sizing', () => {
  it('defaults to one cell: ₹10k × 5 notional and ₹200 risk, the smaller of the two', () => {
    const { svc } = build(LIVE);
    expect(svc.computeQty(100, 98, 'INTRADAY')).toBe(100); // ₹200 / ₹2 risk; notional would allow 500
    expect(svc.computeQty(100, 99.9, 'INTRADAY')).toBe(500); // tight stop: the notional cap binds, then maxQty 500
    expect(svc.computeQty(60000, 59000, 'INTRADAY')).toBe(0); // one share is more than the budget
    expect(svc.computeQty(0, 0, 'INTRADAY')).toBe(0);
  });

  it('takes limits from the settings when given, and ignores blank ones', () => {
    const { svc } = build({ ...LIVE, DHAN_MAX_RISK: '100', DHAN_MAX_QTY: '', DHAN_MAX_NOTIONAL: '5000' });
    expect(svc.computeQty(100, 98, 'INTRADAY')).toBe(50); // ₹100 risk
    expect(svc.computeQty(100, 99.99, 'INTRADAY')).toBe(250); // ₹5,000 × 5 / 100
  });
});

describe('the two locks', () => {
  it('places nothing when the cell is not switched on, not PROVEN, or has no broker id', async () => {
    for (const cell of [
      null,
      { ...PROVEN_ON, liveEnabled: false },
      { ...PROVEN_ON, status: 'TESTING' },
      { ...PROVEN_ON, status: 'PAUSED' },
      { ...PROVEN_ON, stock: { dhanSecurityId: null } },
    ]) {
      const { svc, broker, prisma } = build(LIVE, cell);
      await svc.placeEntry(ENTRY);
      expect(orderPosts(broker)).toHaveLength(0);
      expect(prisma._positions).toHaveLength(0);
    }
  });

  it('places the entry and a resting stop when both locks pass', async () => {
    const { svc, broker, prisma } = build(LIVE, PROVEN_ON, fakeBroker({ fill: 100.1 }));
    await svc.placeEntry(ENTRY);
    const [entry, stop] = orderPosts(broker).map((c) => c.body);
    expect(entry).toMatchObject({ transactionType: 'BUY', orderType: 'MARKET', securityId: '3812', quantity: '100', productType: 'INTRADAY' });
    expect(stop).toMatchObject({ transactionType: 'SELL', orderType: 'STOP_LOSS', securityId: '3812', triggerPrice: '98.00' });
    expect(Number(stop.price)).toBeLessThan(98); // limit just below the trigger for a sell stop
    expect(prisma._positions[0]).toMatchObject({ signalId: 7, status: 'OPEN', securityId: '3812', fillPrice: 100.1, slOrderId: 'S2' });
  });

  it('places nothing in mode off even when both locks pass', async () => {
    const { svc, broker } = build({ ...LIVE, DHAN_TRADING_MODE: 'off' });
    await svc.placeEntry(ENTRY);
    expect(broker.calls).toHaveLength(0);
  });

  it('does not trade swing signals with real money while the swing switch is off', async () => {
    const { svc, broker } = build(LIVE);
    await svc.placeEntry({ ...ENTRY, holdDuration: 'SHORT_SWING' });
    expect(orderPosts(broker)).toHaveLength(0);
  });

  it('only logs in mode log: no broker call, and the exit is logged too', async () => {
    const { svc, broker, prisma } = build({ ...LIVE, DHAN_TRADING_MODE: 'log' });
    await svc.placeEntry(ENTRY);
    await svc.placeExit({ signalId: 7, exitPrice: 101 });
    expect(broker.calls).toHaveLength(0);
    expect(prisma._positions).toHaveLength(0);
  });
});

describe('exits never depend on the entry switch', () => {
  it('cancels the stop and exits at market, booking the result', async () => {
    const { svc, broker, prisma } = build(LIVE, PROVEN_ON, fakeBroker({ fill: 100 }));
    await svc.placeEntry(ENTRY);
    await svc.placeExit({ signalId: 7, exitPrice: 101 });
    expect(broker.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/S2'))).toBe(true);
    const exit = orderPosts(broker).pop()!.body;
    expect(exit).toMatchObject({ transactionType: 'SELL', orderType: 'MARKET', quantity: '100', securityId: '3812' });
    expect(prisma._positions[0]).toMatchObject({ status: 'CLOSED', closeReason: 'market', realizedPnl: 0 });
  });

  it('still exits after the daily loss limit has halted entries', async () => {
    const { svc, broker, prisma, telegram } = build({ ...LIVE, DHAN_MAX_DAILY_LOSS: '150' }, PROVEN_ON, fakeBroker({ fill: 100 }));
    await svc.placeEntry(ENTRY);
    broker.post.mockImplementationOnce(async (url: string, body: any) => {
      broker.calls.push({ method: 'POST', url, body });
      broker.orders.set('X1', { orderStatus: 'TRADED', averageTradedPrice: 98 }); // exit 2 lower: −₹200
      return { data: { orderId: 'X1' } };
    });
    await svc.placeExit({ signalId: 7, exitPrice: 98 });
    expect(prisma._positions[0]).toMatchObject({ status: 'CLOSED', realizedPnl: -200 });
    expect((await svc.status()).entriesHaltedToday).toBe(true);
    expect(telegram.sendAlert).toHaveBeenCalledWith('DHAN: daily loss limit reached', expect.any(String));

    // Entries are now refused...
    const before = orderPosts(broker).length;
    await svc.placeEntry({ ...ENTRY, signalId: 8 });
    expect(orderPosts(broker).length).toBe(before);
    // ...but the configured mode is untouched, so exits keep working.
    expect((await svc.status()).mode).toBe('live');
  });

  it('with the mode switched off while a real position is open, keeps exits alive and says so', async () => {
    const { svc, broker, prisma, telegram } = build({ ...LIVE, DHAN_TRADING_MODE: 'off' }, PROVEN_ON, fakeBroker({ fill: 99 }));
    prisma._positions.push({
      signalId: 7, symbol: 'ZEEL', securityId: '3812', side: 'BUY', qty: 100, simEntryPrice: 100,
      orderId: 'M1', fillPrice: 100, stopPrice: 98, slOrderId: null, status: 'OPEN',
    });
    await (svc as any).detectExitOnly();
    expect((await svc.status()).exitOnly).toBe(true);
    expect(telegram.sendAlert).toHaveBeenCalledWith('DHAN: open position while entries are off', expect.any(String));

    await svc.placeExit({ signalId: 7, exitPrice: 99 }); // not in memory: reloaded from the stored row
    expect(orderPosts(broker).pop()!.body).toMatchObject({ transactionType: 'SELL', orderType: 'MARKET', securityId: '3812' });
    expect(prisma._positions[0].status).toBe('CLOSED');

    await svc.placeEntry({ ...ENTRY, signalId: 9 }); // and still no new entries
    expect(orderPosts(broker)).toHaveLength(1);
  });

  it('does not sell twice when the resting stop has already fired', async () => {
    const { svc, broker, prisma } = build(LIVE, PROVEN_ON, fakeBroker({ fill: 100 }));
    await svc.placeEntry(ENTRY);
    broker.orders.set('S2', { orderStatus: 'TRADED', averageTradedPrice: 97.9 });
    const before = orderPosts(broker).length;
    await svc.placeExit({ signalId: 7, exitPrice: 98 });
    expect(orderPosts(broker).length).toBe(before); // no market exit on top of the fired stop
    expect(prisma._positions[0]).toMatchObject({ status: 'CLOSED', closeReason: 'SL fired', exitFillPrice: 97.9 });
  });
});

describe('swing trades (delivery)', () => {
  const SWING_ON = { ...LIVE, DHAN_SWING_ENABLED: 'true' };
  const SWING = { ...ENTRY, holdDuration: 'SHORT_SWING' };
  /** A service whose stored login says DDPI is active (or not). */
  function swing(ddpi: boolean | null, broker = fakeBroker({ fill: 100 }), env: Record<string, string> = SWING_ON) {
    const built = build(env, PROVEN_ON, broker);
    built.prisma._setToken({ id: 1, token: 'stored-token', expiresAt: new Date(Date.now() + 3600_000), ddpi });
    return built;
  }

  it('needs the swing switch, a buy, and DDPI active on the account', async () => {
    const off = swing(true, fakeBroker(), LIVE);
    await off.svc.placeEntry(SWING);
    expect(off.broker.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    const short = swing(true);
    await short.svc.placeEntry({ ...SWING, signalType: 'SELL' });
    expect(short.broker.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    for (const ddpi of [false, null]) {
      const noDdpi = swing(ddpi);
      await noDdpi.svc.placeEntry(SWING);
      expect(noDdpi.broker.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    }
  });

  it('buys for delivery without leverage and rests a stop that stays overnight', async () => {
    const { svc, broker, prisma } = swing(true);
    await svc.placeEntry(SWING);
    expect(orderPosts(broker)).toHaveLength(1);
    // ₹10,000 at 1x is 100 shares; the ₹200 risk cap over a ₹2 stop is also 100.
    expect(orderPosts(broker)[0].body).toMatchObject({ transactionType: 'BUY', productType: 'CNC', orderType: 'MARKET', quantity: '100' });
    expect(foreverPosts(broker)).toHaveLength(1);
    expect(foreverPosts(broker)[0].body).toMatchObject({
      orderFlag: 'SINGLE', transactionType: 'SELL', productType: 'CNC', orderType: 'LIMIT', quantity: 100, triggerPrice: 98, price: 97,
    });
    expect(prisma._positions[0]).toMatchObject({ product: 'CNC', status: 'OPEN', slOrderId: 'F2' });
    expect(svc.computeQty(2500, 2400, 'SHORT_SWING')).toBe(2); // risk ₹200 / ₹100; notional would allow 4
  });

  it('is left alone by the 15:12 sweep, which still closes an intraday position in the same stock', async () => {
    const broker = fakeBroker({
      fill: 100,
      positions: [
        { tradingSymbol: 'ZEEL', netQty: 100, productType: 'CNC' },
        { tradingSymbol: 'ZEEL', netQty: 40, productType: 'INTRADAY' },
      ],
    });
    const { svc, prisma } = swing(true, broker);
    await svc.placeEntry(SWING);
    prisma._positions.push({
      signalId: 8, symbol: 'ZEEL', securityId: '3812', side: 'BUY', qty: 40, simEntryPrice: 100, product: 'INTRADAY',
      orderId: 'M9', fillPrice: 100, stopPrice: null, slOrderId: null, status: 'OPEN',
    });
    const before = orderPosts(broker).length;
    await svc.squareOffAllOpen('EOD 15:12 square-off');
    const sweep = orderPosts(broker).slice(before);
    expect(sweep).toHaveLength(1);
    expect(sweep[0].body).toMatchObject({ transactionType: 'SELL', productType: 'INTRADAY', quantity: '40' }); // not 140
    expect(prisma._positions.find((p) => p.signalId === 7)).toMatchObject({ status: 'OPEN', slOrderId: 'F2' });
    expect(broker.forever[0].orderStatus).toBe('CONFIRM'); // the overnight stop is untouched
  });

  it('exits by cancelling the overnight stop and selling the delivery shares', async () => {
    const { svc, broker, prisma } = swing(true);
    await svc.placeEntry(SWING);
    await svc.placeExit({ signalId: 7, exitPrice: 104 });
    expect(broker.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/forever/orders/F2'))).toBe(true);
    expect(orderPosts(broker).pop()!.body).toMatchObject({ transactionType: 'SELL', productType: 'CNC', orderType: 'MARKET' });
    expect(prisma._positions[0]).toMatchObject({ status: 'CLOSED', closeReason: 'market' });
  });

  it('does not sell again when the overnight stop has already sold', async () => {
    const { svc, broker, prisma } = swing(true);
    await svc.placeEntry(SWING);
    Object.assign(broker.forever[0], { orderStatus: 'TRADED', averageTradedPrice: 97.5 });
    const before = orderPosts(broker).length;
    await svc.placeExit({ signalId: 7, exitPrice: 98 });
    expect(orderPosts(broker).length).toBe(before);
    expect(prisma._positions[0]).toMatchObject({ status: 'CLOSED', closeReason: 'SL fired', exitFillPrice: 97.5, realizedPnl: -250 });
  });

  it('does not sell when the stop cannot be cancelled and its state is not known', async () => {
    const { svc, broker, prisma, telegram } = swing(true);
    await svc.placeEntry(SWING);
    broker.forever.length = 0; // the broker's list no longer shows it
    broker.delete.mockImplementationOnce(async () => {
      throw new Error('cancel refused');
    });
    const before = orderPosts(broker).length;
    await svc.placeExit({ signalId: 7, exitPrice: 98 });
    expect(orderPosts(broker).length).toBe(before);
    expect(prisma._positions[0].status).toBe('OPEN');
    expect(telegram.sendAlert).toHaveBeenCalledWith('DHAN: EXIT ABORTED (stop cancel failed)', expect.stringContaining('no end-of-day square-off'));
  });

  it('says so loudly when the sell is refused, because nothing closes a delivery position at night', async () => {
    const { svc, broker, prisma, telegram } = swing(true);
    await svc.placeEntry(SWING);
    broker.post.mockImplementationOnce(async () => {
      throw new Error('EDIS authorisation required');
    });
    await svc.placeExit({ signalId: 7, exitPrice: 104 });
    expect(prisma._positions[0].status).toBe('OPEN');
    expect(telegram.sendAlert).toHaveBeenCalledWith('DHAN: SWING EXIT FAILED', expect.stringContaining('Sell them by hand'));
  });

  it('announces a delivery position whose stop was refused twice', async () => {
    const { svc, broker, telegram, prisma } = swing(true, fakeBroker({ fill: 100, foreverStatus: 'REJECTED' }));
    await svc.placeEntry(SWING);
    const limits = foreverPosts(broker).map((c) => c.body.price);
    expect(limits).toEqual([97, 96.05]); // 1% past the trigger, then 2%
    expect(telegram.sendAlert).toHaveBeenCalledWith('DHAN: POSITION UNPROTECTED', expect.stringContaining('NOT closed at the end of the day'));
    expect(prisma._positions[0]).toMatchObject({ status: 'OPEN', slOrderId: null });
  });

  describe('after a restart', () => {
    const row = {
      signalId: 7, symbol: 'ZEEL', securityId: '3812', side: 'BUY', qty: 100, simEntryPrice: 100, product: 'CNC',
      orderId: 'M1', fillPrice: 100, stopPrice: 98, slOrderId: null, status: 'OPEN',
    };
    const restart = async (broker: ReturnType<typeof fakeBroker>) => {
      const built = swing(true, broker);
      built.prisma._positions.push({ ...row });
      await (built.svc as any).reconcileOpenPositions();
      return built.prisma._positions[0].status;
    };

    it('keeps a position whose shares have moved from the day\'s positions to the holdings', async () => {
      expect(await restart(fakeBroker({ positions: [], holdings: [{ tradingSymbol: 'ZEEL', totalQty: 100 }] }))).toBe('OPEN');
    });

    it('keeps it when the holdings cannot be read', async () => {
      expect(await restart(fakeBroker({ positions: [], holdings: 'unreadable' }))).toBe('OPEN');
    });

    it('closes it only when neither the positions nor the holdings show the shares', async () => {
      expect(await restart(fakeBroker({ positions: [], holdings: [{ tradingSymbol: 'INFY', totalQty: 5 }] }))).toBe('CLOSED');
    });
  });

  it('only logs in mode log, without asking Dhan about DDPI', async () => {
    const { svc, broker } = build({ ...SWING_ON, DHAN_TRADING_MODE: 'log' });
    await svc.placeEntry(SWING);
    await svc.placeExit({ signalId: 7, exitPrice: 104 });
    expect(broker.calls).toHaveLength(0);
  });
});

describe('protective stop', () => {
  it('retries once with a wider limit, then announces an unprotected position', async () => {
    const { svc, broker, telegram, prisma } = build(LIVE, PROVEN_ON, fakeBroker({ fill: 100, stopStatus: 'REJECTED' }));
    await svc.placeEntry(ENTRY);
    const stops = orderPosts(broker).filter((c) => c.body.orderType === 'STOP_LOSS').map((c) => Number(c.body.price));
    expect(stops).toHaveLength(2);
    expect(stops[1]).toBeLessThan(stops[0]); // wider buffer on the retry
    expect(telegram.sendAlert).toHaveBeenCalledWith('DHAN: POSITION UNPROTECTED', expect.stringContaining('ZEEL'));
    expect(prisma._positions[0].slOrderId).toBeNull();
    expect(prisma._positions[0].status).toBe('OPEN'); // the entry is kept; only the protection failed
  });
});

describe('login token', () => {
  const TOTP_ENV = { ...LIVE, DHAN_ACCESS_TOKEN: '', DHAN_PIN: '1234', DHAN_TOTP_SECRET: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' };

  it('matches the RFC 6238 test vectors', () => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // base32 of "12345678901234567890"
    expect(totpCode(secret, 59_000)).toBe('287082');
    expect(totpCode(secret, 1111111109_000)).toBe('081804');
    expect(totpCode(secret, 1234567890_000)).toBe('005924');
  });

  it('reuses a stored token after a restart instead of asking Dhan again', async () => {
    const { svc, broker, prisma } = build(TOTP_ENV);
    prisma._setToken({ id: 1, token: 'stored-token', expiresAt: new Date(Date.now() + 3600_000) });
    expect(await (svc as any).getToken()).toBe('stored-token');
    expect(broker.post).not.toHaveBeenCalled();
  });

  it('generates and stores a token, sending the PIN and code as query parameters', async () => {
    const { svc, broker, prisma } = build(TOTP_ENV);
    broker.post.mockImplementationOnce(async (url: string) => {
      broker.calls.push({ method: 'POST', url });
      return { data: { accessToken: 'fresh-token' } };
    });
    expect(await (svc as any).getToken()).toBe('fresh-token');
    expect(broker.calls[0].url).toMatch(/generateAccessToken\?dhanClientId=C1&pin=1234&totp=\d{6}$/);
    expect(prisma.dhanToken.upsert).toHaveBeenCalled();
  });

  it('keeps the DDPI flag from the login answer, also across a restart', async () => {
    const { svc, broker, prisma } = build(TOTP_ENV);
    broker.post.mockImplementationOnce(async () => ({ data: { accessToken: 'fresh-token', givenPowerOfAttorney: true } }));
    await (svc as any).getToken();
    expect((await svc.status()).swing).toMatchObject({ enabled: false, ddpi: true });

    const again = build(TOTP_ENV);
    again.prisma._setToken({ id: 1, token: 'fresh-token', expiresAt: new Date(Date.now() + 3600_000), ddpi: true });
    await (again.svc as any).getToken();
    expect((await again.svc.status()).swing.ddpi).toBe(true);
    expect(prisma.dhanToken.upsert).toHaveBeenCalledWith(expect.objectContaining({ create: expect.objectContaining({ ddpi: true }) }));
  });

  it('waits out Dhan’s two-minute limit and alerts once when login fails', async () => {
    const { svc, broker, telegram } = build(TOTP_ENV);
    broker.post.mockImplementation(async () => {
      throw new Error('getaddrinfo ENOTFOUND auth.dhan.co');
    });
    await expect((svc as any).getToken()).rejects.toThrow('No Dhan access token available');
    await expect((svc as any).getToken()).rejects.toThrow(); // inside the 2-minute window
    expect(broker.post).toHaveBeenCalledTimes(1); // the second attempt never reached Dhan
    expect(telegram.sendAlert).toHaveBeenCalledTimes(1);
    expect(telegram.sendAlert).toHaveBeenCalledWith('DHAN: could not log in', expect.any(String));
    expect(TOKEN_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(120_000);
  });
});

describe('status', () => {
  it('reports mode, limits and open positions, and no credentials', async () => {
    const { svc } = build(LIVE);
    await svc.placeEntry(ENTRY);
    const s = await svc.status();
    expect(s).toMatchObject({ mode: 'live', entriesAllowed: true, exitOnly: false, credentialsConfigured: true });
    expect(s.limits).toMatchObject({ notionalPerOrder: 50000, riskPerOrder: 200, maxDailyLoss: 600 });
    expect(s.openPositions).toHaveLength(1);
    expect(JSON.stringify(s)).not.toContain('manual-token');
  });
});
