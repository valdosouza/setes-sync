/**
 * TRIB.E3.P1 — fluxo do /taxes-ibscbs/sincronize, sem banco. O banco simulado
 * guarda o registro e o diferimento pela chave da migration 090 do setes-api
 * (registro por id + tb_institution_id; diferimento por id + institution +
 * tax), com snapshot no begin e volta no rollback. Prova: o registro gravado
 * com o id da origem e a classificação conferida (só existência,
 * SETES-SYNC#20); reenvio idempotente; diferimento zero sem linha e texto
 * exato sem ponto flutuante; 400/422 sem gravar; deleted='S' marca registro e
 * filhas e desliga as regras da mesma instituição (SETES-SYNC#13); duas
 * instituições no mesmo schema sem mistura.
 */

type Call = { conn: number; kind: string; sql?: string; params?: unknown[] }
type Row = { table: string; id: unknown; inst: unknown; tax?: unknown; params: unknown[]; deleted: 'S' | 'N' }
type Rule = { id: number; inst: number; taxesIbscbsId: number | null }

const mockCalls: Call[] = []
const mockStore = new Map<string, Row>()
const mockRules: Rule[] = []
const mockState = {
  connSeq: 0,
  catalog: new Set<string>(['000001', '011001', '220001']),
}

function mockConn() {
  const id = ++mockState.connSeq
  let snapshot: { store: Map<string, Row>; rules: Rule[] } | null = null
  const push = (kind: string, sql?: string, params?: unknown[]) => mockCalls.push({ conn: id, kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      push('query', sql, params)
      let m: RegExpMatchArray | null
      if (/FROM setes_central\.tb_tax_ibscbs_classification/.test(sql)) {
        return [mockState.catalog.has(String(params[0])) ? [{ code: params[0] }] : []]
      }
      if (/SELECT id FROM tb_taxes_ibscbs WHERE/.test(sql)) {
        const r = mockStore.get(['tb_taxes_ibscbs', params[0], params[1], ''].join('|'))
        return [r ? [{ id: r.id }] : []]
      }
      if ((m = sql.match(/INSERT INTO (tb_taxes_ibscbs\w*)/))) {
        const table = m[1]
        const tax = table === 'tb_taxes_ibscbs_deferral' ? params[2] : undefined
        mockStore.set([table, params[0], params[1], tax ?? ''].join('|'),
          { table, id: params[0], inst: params[1], tax, params, deleted: 'N' })
        return [{ affectedRows: 1 }]
      }
      if ((m = sql.match(/UPDATE (tb_taxes_ibscbs\w*) SET deleted = 'S'.*WHERE id = \? AND tb_institution_id = \?/s))) {
        let n = 0
        for (const r of mockStore.values()) {
          if (r.table === m[1] && r.id === params[0] && r.inst === params[1]) { r.deleted = 'S'; n++ }
        }
        return [{ affectedRows: n }]
      }
      if (/UPDATE tb_tax_rule SET tb_taxes_ibscbs_id = NULL/.test(sql)) {
        let n = 0
        for (const r of mockRules) {
          if (r.taxesIbscbsId === params[0] && r.inst === params[1]) { r.taxesIbscbsId = null; n++ }
        }
        return [{ affectedRows: n }]
      }
      return [[]]
    }),
    beginTransaction: jest.fn(async () => {
      snapshot = {
        store: new Map([...mockStore].map(([k, r]) => [k, { ...r }])),
        rules: mockRules.map(r => ({ ...r })),
      }
      push('begin')
    }),
    commit:   jest.fn(async () => { snapshot = null; push('commit') }),
    rollback: jest.fn(async () => {
      if (snapshot) {
        mockStore.clear(); for (const [k, r] of snapshot.store) mockStore.set(k, r)
        mockRules.length = 0; mockRules.push(...snapshot.rules)
      }
      push('rollback')
    }),
    release: jest.fn(() => push('release')),
  }
}

jest.mock('@shared/db/connection', () => ({
  __esModule: true,
  default: {
    getConnection: jest.fn(async () => mockConn()),
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (/tb_sync_api_key/.test(sql)) {
        const inst = Number(String(params[0]).match(/-i(\d+)$/)?.[1] ?? 7)
        return [[{ tb_institution_id: inst, establishment_code: '001', active: 'S', schema_name: 'setes_teste' }]]
      }
      return [[]]
    }),
  },
}))

jest.mock('@shared/logger/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import request from 'supertest'
import app from '../app'
import logger from '@shared/logger/logger'
import { deferralRateText } from '../modules/sync/endpoints/taxesibscbs'

let keySeq = 0
const post = (payload: object, inst = 7) =>
  request(app).post('/taxes-ibscbs/sincronize').set('X-Api-Key', `k-tx-${++keySeq}-i${inst}`).send(payload)

const full = (over: Record<string, unknown> = {}) => ({
  id: 3,
  description: 'Venda de mercadoria',
  classificationCode: '000001',
  deferrals: [{ tax: 'C', rate: 10.5 }, { tax: 'U', rate: 0 }],
  deleted: 'N',
  ...over,
})

const row = (inst = 7, id = 3) => mockStore.get(['tb_taxes_ibscbs', id, inst, ''].join('|'))
const deferrals = (inst = 7, id = 3, deleted: 'S' | 'N' = 'N') =>
  [...mockStore.values()].filter(r => r.table === 'tb_taxes_ibscbs_deferral' && r.inst === inst && r.id === id && r.deleted === deleted)
const writes = () => mockCalls.filter(c => /^\s*(INSERT|UPDATE)/.test(c.sql ?? ''))
const info = logger.info as jest.Mock

beforeEach(() => {
  mockCalls.length = 0
  mockStore.clear()
  mockRules.length = 0
  Object.assign(mockState, { connSeq: 0, catalog: new Set<string>(['000001', '011001', '220001']) })
  jest.clearAllMocks()
})

describe('deferralRateText — percentual como texto exato', () => {
  it.each([
    [10.5, '10.5'], ['10.50', '10.5'], [3.3330000000000002, '3.333'], [100, '100'], ['0.0001', '0.0001'],
    [0, null], ['0', null], ['0.000', null],
  ])('%p → %p', (input, out) => { expect(deferralRateText(input)).toBe(out) })

  it.each([[-1], [100.0001], ['101'], [12.34567], [1e-7], ['abc'], [NaN], [true]])('%p fora do domínio', input => {
    expect(deferralRateText(input)).toBeUndefined()
  })
})

describe('POST /taxes-ibscbs/sincronize', () => {
  it('grava o registro com o id da origem e a classificação conferida', async () => {
    const res = await post(full())
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, id: 3 })
    const r = row()!
    expect(r).toBeDefined()
    expect(r.params).toEqual([3, 7, 'Venda de mercadoria', '000001'])
    const lookup = mockCalls.find(c => /tb_tax_ibscbs_classification/.test(c.sql ?? ''))!
    expect(lookup.params).toEqual(['000001'])
    expect(lookup.sql).toMatch(/deleted = 'N'/)
    expect(lookup.sql).not.toMatch(/valid/i)
  })

  it('diferimento: zero não grava linha; o resto grava como texto exato', async () => {
    await post(full({ deferrals: [{ tax: 'C', rate: 3.3330000000000002 }, { tax: 'M', rate: '12.5' }, { tax: 'U', rate: 0 }] }))
    const d = deferrals().map(r => [r.tax, r.params[3]]).sort()
    expect(d).toEqual([['C', '3.333'], ['M', '12.5']])
  })

  it('reenvio é idempotente e troca o diferimento inteiro', async () => {
    await post(full())
    await post(full({ description: 'Outra', deferrals: [{ tax: 'U', rate: 5 }] }))
    expect(row()!.params).toEqual([3, 7, 'Outra', '000001'])
    expect(deferrals().map(r => r.tax)).toEqual(['U'])
    expect(deferrals(7, 3, 'S').map(r => r.tax)).toEqual(['C'])
  })

  it('sem diferimento (nulo ou ausente) apaga as linhas que havia', async () => {
    await post(full())
    await post(full({ deferrals: null }))
    expect(deferrals()).toHaveLength(0)
    expect(row()!.deleted).toBe('N')
  })

  it('descrição em branco vira o próprio código', async () => {
    await post(full({ description: '   ' }))
    expect(row()!.params[2]).toBe('000001')
  })

  it('classificação vencida, mas no catálogo, é aceita (só existência)', async () => {
    const res = await post(full({ classificationCode: '220001' }))
    expect(res.status).toBe(200)
    expect(row()!.params[3]).toBe('220001')
  })

  it('classificação fora do catálogo = 422 sem gravar', async () => {
    const res = await post(full({ classificationCode: '999999' }))
    expect(res.status).toBe(422)
    expect(res.body.fields[0].field).toBe('classificationCode')
    expect(row()).toBeUndefined()
    expect(writes()).toHaveLength(0)
  })

  it.each([
    ['sem cClassTrib', { classificationCode: undefined }],
    ['cClassTrib em branco', { classificationCode: '  ' }],
    ['cClassTrib com 5 dígitos', { classificationCode: '00001' }],
    ['descrição longa', { description: 'x'.repeat(101) }],
    ['diferimento negativo', { deferrals: [{ tax: 'C', rate: -1 }] }],
    ['diferimento acima de 100', { deferrals: [{ tax: 'C', rate: 100.5 }] }],
    ['diferimento com 5 casas', { deferrals: [{ tax: 'C', rate: 1.23456 }] }],
    ['diferimento minúsculo', { deferrals: [{ tax: 'C', rate: 1e-7 }] }],
    ['tributo repetido', { deferrals: [{ tax: 'C', rate: 1 }, { tax: 'C', rate: 2 }] }],
    ['tributo desconhecido', { deferrals: [{ tax: 'X', rate: 1 }] }],
    ['id ausente', { id: undefined }],
  ])('%s = 400 sem gravar', async (_n, over) => {
    const res = await post(full(over))
    expect(res.status).toBe(400)
    expect(res.body.ok).toBe(false)
    expect(writes()).toHaveLength(0)
  })

  it("deleted='S' marca o registro e as filhas e desliga as regras da instituição", async () => {
    await post(full())
    mockRules.push({ id: 10, inst: 7, taxesIbscbsId: 3 }, { id: 11, inst: 7, taxesIbscbsId: 4 },
      { id: 12, inst: 8, taxesIbscbsId: 3 })
    const res = await post({ id: 3, deleted: 'S' })
    expect(res.status).toBe(200)
    expect(row()!.deleted).toBe('S')
    expect(deferrals()).toHaveLength(0)
    expect(mockRules).toEqual([
      { id: 10, inst: 7, taxesIbscbsId: null }, { id: 11, inst: 7, taxesIbscbsId: 4 },
      { id: 12, inst: 8, taxesIbscbsId: 3 },
    ])
    const lock = mockCalls.find(c => /SELECT id FROM tb_taxes_ibscbs/.test(c.sql ?? ''))!
    expect(lock.sql).toMatch(/FOR UPDATE/)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('1 regra(s)'), expect.anything())
  })

  it("deleted='S' de registro que não existe não grava e responde 200", async () => {
    const res = await post({ id: 99, deleted: 'S' })
    expect(res.status).toBe(200)
    expect(writes()).toHaveLength(0)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('não existe'), expect.anything())
  })

  it('registro excluído que volta é reativado', async () => {
    await post(full())
    await post({ id: 3, deleted: 'S' })
    await post(full())
    expect(row()!.deleted).toBe('N')
  })

  it('duas instituições no mesmo schema não se misturam', async () => {
    await post(full(), 7)
    await post(full({ classificationCode: '011001', deferrals: [] }), 8)
    expect(row(7)!.params[3]).toBe('000001')
    expect(row(8)!.params[3]).toBe('011001')
    expect(deferrals(7)).toHaveLength(1)
    expect(deferrals(8)).toHaveLength(0)
    await post({ id: 3, deleted: 'S' }, 8)
    expect(row(7)!.deleted).toBe('N')
  })

  it('sem X-Api-Key = 401', async () => {
    const res = await request(app).post('/taxes-ibscbs/sincronize').send(full())
    expect(res.status).toBe(401)
  })
})
