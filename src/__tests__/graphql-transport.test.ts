/**
 * Transport behaviour of GraphQLClient, checked against a local HTTP server.
 * Nothing here talks to Monarch or touches the home directory.
 */

import * as fs from 'fs'
import * as http from 'http'
import * as os from 'os'
import * as path from 'path'
import { AddressInfo } from 'net'
import { MemoryCache, MultiLevelCache, PersistentCache } from '../cache'
import { AuthenticationService } from '../client/auth'
import { GraphQLClient, RateLimitConfig } from '../client/graphql'
import { AccountsAPIImpl } from '../api/accounts'
import { CategoriesAPIImpl } from '../api/categories'
import { TransactionsAPIImpl } from '../api/transactions'

interface RequestBody {
  query: string
  variables: Record<string, unknown>
}

type Handler = (body: RequestBody, res: http.ServerResponse) => void

const auth = {
  ensureValidSession: async () => undefined,
  getToken: () => 'test-token',
  getDeviceUuid: () => 'test-device',
  deleteSession: () => undefined
} as unknown as AuthenticationService

const reply = (res: http.ServerResponse, data: unknown, status = 200, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(data))
}

describe('GraphQLClient transport', () => {
  let server: http.Server
  let url: string
  let requests: RequestBody[]
  let handler: Handler

  beforeEach(async () => {
    requests = []
    server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', chunk => (raw += chunk))
      req.on('end', () => {
        const body = JSON.parse(raw)
        requests.push(body)
        handler(body, res)
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  const client = (timeout?: number) =>
    new GraphQLClient(url, auth, new MemoryCache() as unknown as MultiLevelCache, timeout)

  describe('retries', () => {
    it('sends a mutation once when the server answers 502', async () => {
      handler = (_body, res) => reply(res, {}, 502)
      await expect(client().mutation('mutation CreateThing { x }')).rejects.toThrow('502')
      expect(requests).toHaveLength(1)
    })

    it('still retries a mutation that was refused with 429', async () => {
      handler = (_body, res) =>
        requests.length === 1
          ? reply(res, {}, 429, { 'Retry-After': '1' })
          : reply(res, { data: { ok: true } })
      await expect(client().mutation('mutation CreateThing { x }')).resolves.toEqual({ ok: true })
      expect(requests).toHaveLength(2)
    })

    it('still retries a query on 502', async () => {
      handler = (_body, res) =>
        requests.length === 1 ? reply(res, {}, 502) : reply(res, { data: { ok: true } })
      await expect(client().query('query GetThing { x }')).resolves.toEqual({ ok: true })
      expect(requests).toHaveLength(2)
    })
  })

  describe('timeout', () => {
    const settle = (promise: Promise<unknown>): Promise<Error> =>
      Promise.race([
        promise.then(() => new Error('resolved'), error => error),
        new Promise<Error>(resolve => setTimeout(() => resolve(new Error('still hanging')), 3000))
      ])

    it('ends a query whose connection hangs, without retrying', async () => {
      handler = () => undefined
      const outcome = await settle(client(200).query('query GetThing { x }'))
      expect(outcome).toMatchObject({ code: 'TIMEOUT' })
      expect(requests).toHaveLength(1)
    })

    it('covers a response body that never finishes', async () => {
      handler = (_body, res) => {
        res.writeHead(200)
        res.write('{"data":')
      }
      const outcome = await settle(client(200).query('query GetThing { x }'))
      expect(outcome).toMatchObject({ code: 'TIMEOUT' })
    })

    it('says that a mutation which timed out may have been applied', async () => {
      handler = () => undefined
      const outcome = await settle(client(200).mutation('mutation CreateThing { x }'))
      expect(outcome.message).toMatch(/may still have been applied/)
      expect(requests).toHaveLength(1)
    })
  })

  describe('cache', () => {
    const RULES = 'query GetTransactionRules { transactionRules { id } }'

    it('reads fresh data after a mutation', async () => {
      let rules = ['old']
      handler = (body, res) => {
        if (body.query.startsWith('mutation')) rules = ['old', 'new']
        reply(res, { data: { rules } })
      }
      const c = client()
      await c.query(RULES)
      await c.query(RULES)
      expect(requests).toHaveLength(1)
      await c.mutation('mutation Web_CreateTransactionRuleV2 { x }')
      await expect(c.query(RULES)).resolves.toEqual({ rules: ['old', 'new'] })
    })

    it('clears the cache when the outcome of a mutation is unknown', async () => {
      handler = (body, res) =>
        body.query.startsWith('mutation') ? reply(res, {}, 502) : reply(res, { data: { ok: 1 } })
      const c = client()
      await c.query(RULES)
      await expect(c.mutation('mutation CreateThing { x }')).rejects.toThrow('502')
      await c.query(RULES)
      expect(requests.filter(r => r.query === RULES)).toHaveLength(2)
    })

    it('does not cache a read that was in flight during a mutation', async () => {
      let releaseRead: () => void = () => undefined
      handler = (body, res) => {
        if (body.query.startsWith('query') && requests.length === 1) {
          releaseRead = () => reply(res, { data: { version: 'before' } })
        } else {
          reply(res, { data: { version: 'after' } })
        }
      }
      const c = client()
      const slowRead = c.query(RULES)
      while (requests.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
      await c.mutation('mutation CreateThing { x }')
      releaseRead()
      await slowRead
      await expect(c.query(RULES)).resolves.toEqual({ version: 'after' })
    })

    it('keeps different queries with the same operation name apart', async () => {
      handler = (body, res) => reply(res, { data: { text: body.query } })
      const c = client()
      const short = 'query GetCategories { categories { id } }'
      const long = 'query GetCategories { categories { id name } }'
      await expect(c.query(short)).resolves.toEqual({ text: short })
      await expect(c.query(long)).resolves.toEqual({ text: long })
    })

    it('empties the disk cache at once, so the next process cannot read it back', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-cache-'))
      try {
        const first = new PersistentCache('test-key', dir)
        first.set('GetTransactionRules', ['old'])
        first.close()
        expect(new PersistentCache('test-key', dir).get('GetTransactionRules')).toEqual(['old'])
        first.clear()
        expect(new PersistentCache('test-key', dir).get('GetTransactionRules')).toBeUndefined()
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('queries recorded from the web app', () => {
    // Fields the API accepted on 2026-12-22. It answers 400 when a query names any other root field.
    const roots: Record<string, unknown> = {
      householdTransactionTags: [{ id: 't1', name: 'Tag', transactionCount: 3 }],
      categoryGroups: [{ id: 'g1', name: 'Food', categories: [{ id: 'c1', name: 'Groceries' }] }],
      merchants: [{ id: 'm1', name: 'Shop', transactionCount: 9 }],
      allTransactions: { totalCount: 42 }
    }

    beforeEach(() => {
      handler = (body, res) => {
        const root = body.query.match(/\{\s*(\w+)/)?.[1] ?? ''
        const knownFields = !/displayName|isDefault|createdAt|totalAmount|logoUrl/.test(body.query)
        return root in roots && knownFields
          ? reply(res, { data: { [root]: roots[root] } })
          : reply(res, {}, 400)
      }
    })

    it('loads tags, category groups, merchants and the summary card', async () => {
      const c = client()
      const categories = new CategoriesAPIImpl(c)
      const transactions = new TransactionsAPIImpl(c)

      await expect(categories.getTags()).resolves.toEqual(roots.householdTransactionTags)
      await expect(transactions.getTransactionTags()).resolves.toEqual(roots.householdTransactionTags)
      await expect(categories.getCategoryGroups()).resolves.toEqual(roots.categoryGroups)
      await expect(transactions.getTransactionCategoryGroups()).resolves.toEqual(roots.categoryGroups)
      await expect(transactions.getMerchants({ search: 'sh', limit: 5 })).resolves.toEqual(roots.merchants)
      expect(requests[requests.length - 1].variables).toEqual({ search: 'sh', limit: 5 })
      await expect(transactions.getTransactionsSummaryCard()).resolves.toEqual({ totalTransactions: 42 })
    })
  })
})

describe('account balances and categories', () => {
  const api = (data: unknown) => {
    const query = jest.fn().mockResolvedValue(data)
    return { query, graphql: { query } as unknown as GraphQLClient }
  }
  const id = '123456789'

  it('getHistory returns every day within the dates', async () => {
    const { graphql, query } = api({
      account: { id },
      snapshots: [
        { date: '2026-10-31', signedBalance: 1 },
        { date: '2026-11-01', signedBalance: -2 },
        { date: '2026-11-02', signedBalance: 3 },
        { date: '2026-11-03', signedBalance: 4 }
      ]
    })
    const accounts = new AccountsAPIImpl(graphql)

    expect(await accounts.getHistory(id, '2026-11-01', '2026-11-02')).toEqual([
      { accountId: id, date: '2026-11-01', balance: -2 },
      { accountId: id, date: '2026-11-02', balance: 3 }
    ])
    expect(query.mock.calls[0][1]).toEqual({ id })
    expect(await accounts.getHistory(id)).toHaveLength(4)
  })

  it('getHistory rejects an account Monarch does not know', async () => {
    const { graphql } = api({ account: null, snapshots: [] })
    await expect(new AccountsAPIImpl(graphql).getHistory(id)).rejects.toThrow('not found')
  })

  it('getBalances dates each balance from the start date, across a clock change', async () => {
    const { graphql, query } = api({
      accounts: [
        { id: 'a', recentBalances: [10, null, 12, 13] },
        { id: 'b', recentBalances: [] }
      ]
    })

    expect(await new AccountsAPIImpl(graphql).getBalances('2026-10-31', '2026-11-02')).toEqual([
      { accountId: 'a', date: '2026-10-31', balance: 10 },
      { accountId: 'a', date: '2026-11-02', balance: 12 }
    ])
    expect(query.mock.calls[0][1]).toEqual({ startDate: '2026-10-31' })
  })

  it('getBalances with only an end date returns that day', async () => {
    const { graphql } = api({ accounts: [{ id: 'a', recentBalances: [10, 11] }] })
    expect(await new AccountsAPIImpl(graphql).getBalances(undefined, '2026-11-02')).toEqual([
      { accountId: 'a', date: '2026-11-02', balance: 10 }
    ])
  })

  it('getBalances without dates returns the current balances', async () => {
    const { graphql } = api({ accounts: [{ id: 'a', currentBalance: 7, isHidden: true }] })
    expect(await new AccountsAPIImpl(graphql).getBalances()).toEqual([
      { accountId: 'a', date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), balance: 7 }
    ])
  })

  it('getHoldings lists the securities of every account, or of one', async () => {
    const holding = (id: string, account: string) => ({ id, name: id, account: { id: account, displayName: account } })
    const { graphql } = api({ portfolio: { aggregateHoldings: { edges: [
      { node: { holdings: [holding('h1', '111111'), holding('h2', '222222')] } },
      { node: { holdings: [holding('h3', '111111')] } }
    ] } } })
    const accounts = new AccountsAPIImpl(graphql)

    expect((await accounts.getHoldings()).map(h => h.id)).toEqual(['h1', 'h2', 'h3'])
    expect((await accounts.getHoldings('111111')).map(h => h.id)).toEqual(['h1', 'h3'])
  })

  it('both category reads send the same query', async () => {
    const { graphql, query } = api({ categories: [] })
    await new CategoriesAPIImpl(graphql).getCategories()
    await new TransactionsAPIImpl(graphql).getTransactionCategories()
    expect(query.mock.calls[1][0]).toBe(query.mock.calls[0][0])
  })
})

describe('GraphQLClient rate limit', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  const sendTimes = async (count: number, rateLimit?: RateLimitConfig) => {
    const c = new GraphQLClient('http://unused', auth, undefined, undefined, rateLimit)
    const start = Date.now()
    const times: number[] = []
    const { rateLimit: waitForSlot } = c as unknown as { rateLimit: () => Promise<void> }
    // All at once: concurrent callers must not share a slot
    const all = Promise.all(
      Array.from({ length: count }, () => waitForSlot.call(c).then(() => times.push(Date.now() - start)))
    )
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000)
    await all
    return times
  }

  it('lets a burst of 10 through, then settles at 60 a minute', async () => {
    const times = await sendTimes(130)

    expect(times[9]).toBeLessThan(3500)
    expect(times[36]).toBeLessThan(30000) // a full extract is 37 pages
    times.slice(1).forEach((time, i) => expect(time - times[i]).toBeGreaterThanOrEqual(250))
    times.slice(60).forEach((time, i) => expect(time - times[i]).toBeGreaterThanOrEqual(60000))
  })

  it('follows the configured limits', async () => {
    const times = await sendTimes(7, { requestsPerMinute: 6, burstLimit: 2 })

    expect(times[1]).toBeLessThan(500)
    expect(times[2]).toBeGreaterThanOrEqual(10000)
    expect(times[6]).toBeGreaterThanOrEqual(60000)
  })
})
