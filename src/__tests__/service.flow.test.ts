/**
 * SETES-SYNC#10 (PROD.E7.P1) — /service/sincronize: mercadoria já gravada
 * (kind P, M ou C) não vira serviço pelo sync: 409 PRODUCT_KIND_MISMATCH,
 * rollback e nada gravado em tb_product. Serviço novo e serviço já gravado
 * seguem gravando. Sem banco.
 */

type Ev = { kind: string; sql?: string; params?: unknown[] }
const mockEvents: Ev[] = []
const mockState = { categorySynced: true, storedKind: null as string | null }

function mockConn() {
  const push = (kind: string, sql?: string, params?: unknown[]) => mockEvents.push({ kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      push('query', sql, params)
      // o /service lê a categoria e o produto SEM schema (depois do USE)
      if (/FROM tb_category/.test(sql)) return [mockState.categorySynced ? [{ id: 12 }] : []]
      if (/FROM tb_product WHERE id/.test(sql)) {
        return [mockState.storedKind ? [{ id: 601, kind: mockState.storedKind }] : []]
      }
      return [[]]
    }),
    beginTransaction: jest.fn(async () => push('begin')),
    commit:           jest.fn(async () => push('commit')),
    rollback:         jest.fn(async () => push('rollback')),
    release:          jest.fn(() => push('release')),
  }
}

jest.mock('@shared/db/connection', () => ({
  __esModule: true,
  default: {
    getConnection: jest.fn(async () => mockConn()),
    query: jest.fn(async (sql: string) => {
      if (/tb_sync_api_key/.test(sql)) {
        return [[{ tb_institution_id: 7, establishment_code: '001', active: 'S', schema_name: 'setes_teste' }]]
      }
      return [[]]
    }),
  },
}))

import request from 'supertest'
import app from '../app'

const asService = { id: 601, product: { description: 'MAO DE OBRA', categoryId: 12 } }
const post = (key: string) =>
  request(app).post('/service/sincronize').set('X-Api-Key', key).send(asService)
const productWrite = (verb: 'INSERT' | 'UPDATE') =>
  mockEvents.find(e => (verb === 'INSERT' ? /^\s*INSERT INTO tb_product\b/ : /^\s*UPDATE tb_product\b/).test(e.sql ?? ''))

beforeEach(() => {
  mockEvents.length = 0
  mockState.categorySynced = true
  mockState.storedKind = null
})

describe('/service — mercadoria gravada não vira serviço (SETES-SYNC#10)', () => {
  it("serviço novo: 200 e o INSERT grava kind 'S'", async () => {
    const res = await post('k-svc-new')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 601 })
    const insert = productWrite('INSERT')
    expect(insert).toBeDefined()
    expect(insert!.sql).toMatch(/VALUES \(\?, \?, 'S'/)
  })

  it("serviço já gravado como 'S': 200 e UPDATE", async () => {
    mockState.storedKind = 'S'
    const res = await post('k-svc-upd')
    expect(res.status).toBe(200)
    expect(productWrite('INSERT')).toBeUndefined()
    expect(productWrite('UPDATE')).toBeDefined()
  })

  it.each(['P', 'M', 'C'])("gravado como '%s': 409 PRODUCT_KIND_MISMATCH, rollback e nada gravado", async (kind) => {
    mockState.storedKind = kind
    const res = await post(`k-svc-refuse-${kind}`)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('PRODUCT_KIND_MISMATCH')
    expect(res.body.error).toMatch(/mercadoria/)
    expect(mockEvents.some(e => e.kind === 'rollback')).toBe(true)
    expect(mockEvents.some(e => e.kind === 'commit')).toBe(false)
    expect(productWrite('INSERT')).toBeUndefined()
    expect(productWrite('UPDATE')).toBeUndefined()
  })

  it('o Swagger do /service documenta o PRODUCT_KIND_MISMATCH no 409', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { swaggerSpec } = require('@shared/swagger/swagger-config')
    expect(swaggerSpec.paths['/service/sincronize'].post.responses['409'].description)
      .toMatch(/PRODUCT_KIND_MISMATCH/)
  })
})
