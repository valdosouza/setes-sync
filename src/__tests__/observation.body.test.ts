/**
 * TRIB.E1.P1 — /observation/sincronize: grava os 5 campos pela PK
 * (id, instituição), reenvio é o mesmo upsert (sem duplicar), deleted='S' é
 * soft delete (UPDATE, nunca DELETE) e instituições diferentes ficam em
 * linhas diferentes. Sem banco.
 */

type Call = { sql: string; params?: unknown[] }
const mockCalls: Call[] = []
const mockState = { institutionId: 7 }

jest.mock('@shared/db/connection', () => ({
  __esModule: true,
  default: {
    getConnection: jest.fn(async () => ({
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        mockCalls.push({ sql, params })
        return [[]]
      }),
      beginTransaction: jest.fn(async () => undefined),
      commit: jest.fn(async () => undefined),
      rollback: jest.fn(async () => undefined),
      release: jest.fn(),
    })),
    query: jest.fn(async (sql: string) => {
      if (/tb_sync_api_key/.test(sql)) {
        return [[{ tb_institution_id: mockState.institutionId, establishment_code: '001', active: 'S', schema_name: 'setes_teste' }]]
      }
      return [[]]
    }),
  },
}))

import request from 'supertest'
import app from '../app'

const post = (key: string, payload: object) =>
  request(app).post('/observation/sincronize').set('X-Api-Key', key).send(payload)
const upserts = () => mockCalls.filter(c => /INSERT INTO tb_observation/.test(c.sql))
const params = (i: number) => upserts()[i].params as unknown[]

beforeEach(() => {
  mockCalls.length = 0
  mockState.institutionId = 7
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe('/observation/sincronize', () => {
  it('grava os 5 campos no schema do cliente e responde {ok, id}', async () => {
    const res = await post('k-obs-1', { id: 1, description: 'Geral', note: 'Texto fiscal', general: '1', deleted: 'N' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, id: 1 })
    expect(mockCalls.some(c => c.sql === 'USE `setes_teste`')).toBe(true)
    expect(upserts()).toHaveLength(1)
    expect(params(0)).toEqual([1, 7, 'Geral', 'Texto fiscal', '1', 'N'])
  })

  it('reenvio com a mesma chave é upsert pela PK (não duplica)', async () => {
    await post('k-obs-2', { id: 1, description: 'A' })
    await post('k-obs-2', { id: 1, description: 'B' })
    expect(upserts()).toHaveLength(2)
    expect(upserts().every(c => /ON DUPLICATE KEY UPDATE/.test(c.sql))).toBe(true)
    expect([params(0).slice(0, 2), params(1).slice(0, 2)]).toEqual([[1, 7], [1, 7]])
  })

  it("deleted='S' não remove a linha (upsert, nunca DELETE)", async () => {
    const res = await post('k-obs-3', { id: 1, deleted: 'S' })
    expect(res.status).toBe(200)
    expect(mockCalls.some(c => /DELETE\s+FROM/i.test(c.sql))).toBe(false)
    expect(params(0)[5]).toBe('S')
  })

  it('instituições diferentes ficam em linhas diferentes (a chave leva a instituição)', async () => {
    await post('k-obs-4', { id: 1, description: 'X' })
    mockState.institutionId = 8
    await post('k-obs-5', { id: 1, description: 'X' })
    expect([params(0)[1], params(1)[1]]).toEqual([7, 8])
  })

  it('note longo passa intacto', async () => {
    const note = 'Linha fiscal 1\r\n'.repeat(2000)
    const res = await post('k-obs-6', { id: 2, note })
    expect(res.status).toBe(200)
    expect(params(0)[3]).toBe(note)
  })

  it('opcionais ausentes viram NULL; id inválido e description > 100 dão 400', async () => {
    await post('k-obs-7', { id: 3 })
    expect(params(0)).toEqual([3, 7, null, null, null, 'N'])
    expect((await post('k-obs-7', { id: 0 })).status).toBe(400)
    expect((await post('k-obs-7', { id: 4, description: 'x'.repeat(101) })).status).toBe(400)
  })
})
