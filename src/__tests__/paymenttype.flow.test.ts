/**
 * SETES-SYNC#12 (Valdo 2026-11-30, "Um para todos") — /payment-type/sincronize:
 * o código da NF-e (id_nfce) fica na linha CENTRAL compartilhada; no REUSO o sync
 * só COMPLETA o código quando a central está vazia e nunca troca um código que já
 * existe (cláusula do WHERE; o banco de verdade a executa em paymenttype.db.test.ts).
 * Código diferente do gravado: fica o da central, com aviso no log. Sem banco.
 */

type Ev = { conn: number; kind: string; sql?: string; params?: unknown[] }
const mockEvents: Ev[] = []
// found: a linha central achada pelo dedupe (null = criação);
// affectedRows: o que o UPDATE do completar devolve; storedNfce: o SELECT id_nfce.
const mockState = {
  connSeq: 0,
  found: null as null | { id: number; deleted: string },
  affectedRows: 1,
  storedNfce: null as string | null,
}

function mockConn() {
  const id = ++mockState.connSeq
  const push = (kind: string, sql?: string, params?: unknown[]) => mockEvents.push({ conn: id, kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      push('query', sql, params)
      if (/SELECT id, deleted FROM setes_central/.test(sql)) return [mockState.found ? [mockState.found] : []]
      if (/MAX\(id\)/.test(sql)) return [[{ nextId: 9 }]]
      if (/UPDATE setes_central\.tb_payment_types SET id_nfce/.test(sql)) return [{ affectedRows: mockState.affectedRows }]
      if (/SELECT id_nfce FROM setes_central\.tb_payment_types/.test(sql)) return [[{ id_nfce: mockState.storedNfce }]]
      return [[]]
    }),
    beginTransaction: jest.fn(async () => push('begin')),
    commit:           jest.fn(async () => push('commit')),
    rollback:         jest.fn(async () => push('rollback')),
    release:          jest.fn(() => push('release')),
    destroy:          jest.fn(() => push('destroy')),
  }
}

jest.mock('@shared/db/connection', () => ({
  __esModule: true,
  default: {
    getConnection: jest.fn(async () => mockConn()),
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      mockEvents.push({ conn: 0, kind: 'pool', sql, params })
      if (/tb_sync_api_key/.test(sql)) {
        return [[{ tb_institution_id: 7, establishment_code: '001', active: 'S', schema_name: 'setes_teste' }]]
      }
      return [[]]
    }),
  },
}))

import request from 'supertest'
import app from '../app'

const FILL = /UPDATE setes_central\.tb_payment_types SET id_nfce/
const sqlOf = (e: Ev) => e.sql ?? ''
const fills = () => mockEvents.filter(e => FILL.test(sqlOf(e)))
let warn: jest.SpyInstance

beforeEach(() => {
  mockEvents.length = 0
  mockState.connSeq = 0
  mockState.found = { id: 9, deleted: 'N' }
  mockState.affectedRows = 1
  mockState.storedNfce = null
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

let keySeq = 0
const post = (payload: object) =>
  request(app).post('/payment-type/sincronize').set('X-Api-Key', `k-pt-${++keySeq}`).send(payload)

describe('/payment-type — o reuso completa o código da NF-e vazio (SETES-SYNC#12)', () => {
  it('(a) reuso com código: completa só se a central está vazia, sem criar linha', async () => {
    const res = await post({ description: 'CARTAO DEBITO', idNfce: '04' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 9 })
    expect(fills()).toHaveLength(1)
    expect(fills()[0].params).toEqual(['04', 9])
    expect(sqlOf(fills()[0])).toMatch(/id_nfce IS NULL OR TRIM\(id_nfce\) = ''/)
    expect(mockEvents.some(e => /INSERT INTO setes_central/.test(sqlOf(e)))).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('(b1) reuso sem código: nada a completar', async () => {
    const res = await post({ description: 'CARTAO DEBITO' })
    expect(res.status).toBe(200)
    expect(fills()).toEqual([])
  })

  it('(b2) reuso com código vazio (legado): conta como ausente, nada a completar', async () => {
    const res = await post({ description: 'CARTAO DEBITO', idNfce: '' })
    expect(res.status).toBe(200)
    expect(fills()).toEqual([])
  })

  it('(c) criação: o código entra no INSERT, como sempre, sem o completar', async () => {
    mockState.found = null
    const res = await post({ description: 'PIX', idNfce: '17' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 9 })
    const insert = mockEvents.find(e => /INSERT INTO setes_central/.test(sqlOf(e)))!
    expect(insert.params).toEqual([9, 'PIX', '17'])
    expect(fills()).toEqual([])
  })

  it('(d) o completar corre na transação do dedupe, antes do vínculo e do commit', async () => {
    await post({ description: 'CARTAO DEBITO', idNfce: '04' })
    const at = (pred: (e: Ev) => boolean) => mockEvents.findIndex(pred)
    const begin  = at(e => e.kind === 'begin')
    const dedupe = at(e => /SELECT id, deleted FROM setes_central/.test(sqlOf(e)))
    const fill   = at(e => FILL.test(sqlOf(e)))
    const link   = at(e => /tb_institution_has_payment_types/.test(sqlOf(e)))
    const commit = at(e => e.kind === 'commit')
    expect(mockEvents[fill].conn).toBe(mockEvents[dedupe].conn)
    expect(begin).toBeLessThan(dedupe)
    expect(dedupe).toBeLessThan(fill)
    expect(fill).toBeLessThan(link)
    expect(link).toBeLessThan(commit)
  })

  it('(e) código malformado: 400 sem abrir transação nem consultar na conexão', async () => {
    const res = await post({ description: 'CARTAO DEBITO', idNfce: '4' })
    expect(res.status).toBe(400)
    const onConn = mockEvents.filter(e => e.conn > 0)
    expect(onConn.some(e => e.kind === 'begin' || e.kind === 'query')).toBe(false)
  })

  it('(f) central já tem outro código: fica o dela, responde 200 e avisa no log', async () => {
    mockState.affectedRows = 0
    mockState.storedNfce = '01'
    const res = await post({ description: 'CARTAO DEBITO', idNfce: '04' })
    expect(res.status).toBe(200)
    expect(warn).toHaveBeenCalledTimes(1)
    const [msg, meta] = warn.mock.calls[0]
    expect(String(msg)).toMatch(/código da NF-e/)
    expect(meta).toEqual(expect.objectContaining({ description: 'CARTAO DEBITO', stored: '01', received: '04' }))

    warn.mockClear()
    mockState.storedNfce = '04'                    // o mesmo código: nada a avisar
    await post({ description: 'CARTAO DEBITO', idNfce: '04' })
    expect(warn).not.toHaveBeenCalled()
  })
})
