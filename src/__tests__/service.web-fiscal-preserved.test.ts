/**
 * Q-SY25 (PROD.E4.P1) — o envio de serviços do ERP Desktop
 * (/service/sincronize) PRESERVA a regra de ISS e o NBS gravados pela web:
 * o endpoint escreve só tb_product (kind 'S') e nunca cita tb_service
 * (tb_service_tax_rule_id, nbs) nem tb_service_ibscbs — o enquadramento
 * fiscal do serviço é fato da web (D-PR45). No banco do setes-api a FK
 * tb_service → tb_product não tem cascata e não há gatilho em tb_product
 * (036, 066, 002, 069, 091), então um SQL que não cita tb_service não muda
 * a linha dela. A cerca no fim varre src/ (fora dos testes): nenhum escritor
 * de tb_service/tb_service_ibscbs nasce no setes-sync. Sem banco.
 */
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, relative } from 'path'

type Ev = { kind: string; sql?: string; params?: unknown[] }
const mockEvents: Ev[] = []
const mockState = { storedKind: null as string | null }

function mockConn() {
  const push = (kind: string, sql?: string, params?: unknown[]) => mockEvents.push({ kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      push('query', sql, params)
      if (/FROM tb_category/.test(sql)) return [[{ id: 12 }]]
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

const post = (key: string, deleted?: 'S' | 'N') =>
  request(app).post('/service/sincronize').set('X-Api-Key', key)
    .send({ id: 601, ...(deleted ? { deleted } : {}), product: { description: 'MAO DE OBRA', categoryId: 12 } })

// o que a web grava e o legado não produz (D-PR45)
const WEB_FISCAL = /\btb_service\b|\btb_service_ibscbs\b|\btb_service_tax_rule_id\b|\bnbs\b/i
const sqlOf = () => mockEvents.filter(e => e.kind === 'query').map(e => e.sql ?? '')
const productWrite = (verb: 'INSERT' | 'UPDATE') =>
  sqlOf().filter(s => (verb === 'INSERT' ? /^\s*INSERT INTO tb_product\b/ : /^\s*UPDATE tb_product\b/).test(s))

beforeEach(() => {
  mockEvents.length = 0
  mockState.storedKind = null
})

describe('/service/sincronize preserva a regra de ISS e o NBS da web (Q-SY25)', () => {
  it('serviço novo: 200, INSERT em tb_product e nenhum SQL cita tb_service, tb_service_ibscbs ou nbs', async () => {
    const res = await post('k-q25-new')
    expect(res.status).toBe(200)
    expect(productWrite('INSERT')).toHaveLength(1)
    expect(sqlOf().filter(s => WEB_FISCAL.test(s))).toEqual([])
  })

  it("serviço já gravado 'S': 200, UPDATE em tb_product e nenhum SQL cita tb_service, tb_service_ibscbs ou nbs", async () => {
    mockState.storedKind = 'S'
    const res = await post('k-q25-upd')
    expect(res.status).toBe(200)
    expect(productWrite('UPDATE')).toHaveLength(1)
    expect(sqlOf().filter(s => WEB_FISCAL.test(s))).toEqual([])
  })

  it("serviço já gravado 'S' com deleted 'S': só UPDATE em tb_product, sem tocar tb_service", async () => {
    mockState.storedKind = 'S'
    const res = await post('k-q25-del', 'S')
    expect(res.status).toBe(200)
    const upd = productWrite('UPDATE')
    expect(upd).toHaveLength(1)
    const updEv = mockEvents.find(e => e.sql === upd[0])!
    // [identifier, description, categoryId, financialPlansId, promotion, highlights, active, published, note, deleted, id, institution]
    expect(updEv.params![9]).toBe('S')
    expect(sqlOf().filter(s => WEB_FISCAL.test(s))).toEqual([])
  })
})

describe('cerca: nenhum escritor de tb_service/tb_service_ibscbs no setes-sync (D-PR45)', () => {
  const WRITER = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+[`\w.${}]*?`?tb_service(_ibscbs)?`?\b/i
  const SRC = join(__dirname, '..')

  function tsFiles(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) return name === '__tests__' ? [] : tsFiles(full)
      return full.endsWith('.ts') ? [full] : []
    })
  }

  it('a expressão pega as formas de escrita e deixa a regra de ISS de fora', () => {
    expect(WRITER.test('UPDATE tb_service SET nbs = ?')).toBe(true)
    expect(WRITER.test('UPDATE `${s}`.tb_service SET nbs = ?')).toBe(true)
    expect(WRITER.test('INSERT INTO\n  tb_service_ibscbs (id)')).toBe(true)
    expect(WRITER.test('DELETE FROM setes_x.tb_service WHERE id = ?')).toBe(true)
    expect(WRITER.test('REPLACE INTO `tb_service` (id)')).toBe(true)
    expect(WRITER.test('UPDATE tb_service_tax_rule SET aliq = ?')).toBe(false)
    expect(WRITER.test('UPDATE tb_product SET kind = ?')).toBe(false)
  })

  it('nenhum arquivo de src/ (fora dos testes) escreve em tb_service ou tb_service_ibscbs', () => {
    const files = tsFiles(SRC)
    expect(files.length).toBeGreaterThan(20)
    const writers = files.filter(f => WRITER.test(readFileSync(f, 'utf8'))).map(f => relative(SRC, f))
    expect(writers).toEqual([])
  })
})
