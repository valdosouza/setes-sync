/**
 * ENT.E7.P1 (PM-7, plano de correção da migração do cadastro) — /customer/sincronize,
 * bloco fiscal do cliente (tb_entity_tax):
 *  - T1: indicador de IE fora de 1, 2 e 9 e regime fora da lista de CRT da web
 *    (ERP-DESKTOP-SINCRONIZADOR#16) são recusados com código próprio, antes da
 *    transação (a dedução do indicador é do Sincronizador, ERP-DESKTOP-SINCRONIZADOR#10);
 *  - T2: chave ausente no bloco não altera a coluna gravada (fora do ON DUPLICATE KEY UPDATE);
 *  - T3: o bloco não é gravado quando a entidade é o próprio estabelecimento.
 * Sem banco: pool e conexão falsos; o motor da cadeia (saveSyncEntity) é simulado.
 * Os rótulos vão por extenso de propósito (o teste não importa a lista do código).
 */

type Ev = { conn: number; kind: string; sql?: string; params?: unknown[] }
const mockEvents: Ev[] = []
const mockState = { connSeq: 0, entityId: 50 }

function mockConn() {
  const id = ++mockState.connSeq
  const push = (kind: string, sql?: string, params?: unknown[]) => mockEvents.push({ conn: id, kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => { push('query', sql, params); return [[]] }),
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

jest.mock('../modules/sync/sync.entity', () => ({
  ...jest.requireActual('../modules/sync/sync.entity'),
  saveSyncEntity: jest.fn(async () => ({ entityId: mockState.entityId })),
}))

import request from 'supertest'
import app from '../app'

const sqlOf = (e: Ev) => e.sql ?? ''
const taxInserts = () => mockEvents.filter(e => /INSERT INTO tb_entity_tax/.test(sqlOf(e)))
const taxInsert = () => { const t = taxInserts(); expect(t).toHaveLength(1); return t[0] }
const updateClause = (e: Ev) => sqlOf(e).split('ON DUPLICATE KEY UPDATE')[1] ?? ''
// Ordem das colunas no INSERT: id, institution, consumer, tax_regime, by_pass_st, ind_ie_dest, ...
const regimeParam = (e: Ev) => (e.params as unknown[])[3]
const indIeParam  = (e: Ev) => (e.params as unknown[])[5]
const began = () => mockEvents.some(e => e.kind === 'begin')
let warn: jest.SpyInstance

beforeEach(() => {
  mockEvents.length = 0
  mockState.connSeq = 0
  mockState.entityId = 50
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

let keySeq = 0
const post = (entityTax?: object) =>
  request(app).post('/customer/sincronize').set('X-Api-Key', `k-cust-${++keySeq}`).send({
    personType: 'N',
    entity: { nameCompany: 'CLIENTE TESTE' },
    customer: { active: 'S' },
    ...(entityTax === undefined ? {} : { entityTax }),
  })

const CONTRACT_BLOCK = {
  consumer: 'S', taxRegime: null, byPassSt: 'N', indIeDest: '1',
  issExigibilidade: null, issProcessNr: null, issRetido: 'N', issIndIncFiscal: 'N',
  autoSendInvoice: 'N', autoSendInvoiceJustXml: 'N',
}
const ALL_COLUMNS = ['consumer', 'tax_regime', 'by_pass_st', 'ind_ie_dest', 'iss_exigibilidade',
  'iss_process_nr', 'iss_retido', 'iss_ind_inc_fiscal', 'auto_send_invoice', 'auto_send_invoice_just_xml']

describe('/customer — T1: domínio do bloco fiscal, recusado com código próprio', () => {
  it.each([
    ['T1a', '0'],
    ['T1b', null],
    ['T1h', ''],
    ['T1g', '01'],
  ])('(%s) indicador %p: 400 ENTITY_TAX_IND_IE_DEST_INVALID, sem transação', async (_t, ind) => {
    const res = await post({ indIeDest: ind })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('ENTITY_TAX_IND_IE_DEST_INVALID')
    expect(res.body.fields).toEqual([expect.objectContaining({ field: 'entityTax.indIeDest' })])
    expect(began()).toBe(false)
    expect(mockEvents.some(e => /INSERT/.test(sqlOf(e)))).toBe(false)
  })

  it.each(['1', '2', '9'])('(T1c) indicador %p: 200 e gravado', async ind => {
    const res = await post({ indIeDest: ind })
    expect(res.status).toBe(200)
    expect(indIeParam(taxInsert())).toBe(ind)
  })

  it('(T1f) indicador com espaços em volta: 200, gravado sem eles', async () => {
    const res = await post({ indIeDest: ' 1 ' })
    expect(res.status).toBe(200)
    expect(indIeParam(taxInsert())).toBe('1')
  })

  it.each([
    ['T1d', '3 - Regime Normal - Lucro Real'],
    ['T1i', ''],
  ])('(%s) regime %p: 400 ENTITY_TAX_REGIME_INVALID, sem transação', async (_t, regime) => {
    const res = await post({ indIeDest: '1', taxRegime: regime })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('ENTITY_TAX_REGIME_INVALID')
    expect(res.body.fields).toEqual([expect.objectContaining({ field: 'entityTax.taxRegime' })])
    expect(began()).toBe(false)
    expect(mockEvents.some(e => /INSERT/.test(sqlOf(e)))).toBe(false)
  })

  it.each([
    '1 - Simples Nacional',
    '2 - Simples Nacional - excesso de sublimite de receita bruta',
    '3 - Regime Normal',
    '4 - Simples Nacional - MEI',
    null,
  ])('(T1e) regime %p: 200 e gravado', async regime => {
    const res = await post({ indIeDest: '1', taxRegime: regime })
    expect(res.status).toBe(200)
    expect(regimeParam(taxInsert())).toBe(regime)
  })

  it('(T1j) regime com espaços em volta: 200, gravado sem eles', async () => {
    const res = await post({ indIeDest: '1', taxRegime: ' 1 - Simples Nacional ' })
    expect(res.status).toBe(200)
    expect(regimeParam(taxInsert())).toBe('1 - Simples Nacional')
  })
})

describe('/customer — T2: chave ausente no bloco não altera a coluna gravada', () => {
  it('(T2a) só o indicador: o UPDATE regrava só o indicador', async () => {
    const res = await post({ indIeDest: '1' })
    expect(res.status).toBe(200)
    const upd = updateClause(taxInsert())
    expect(upd).toMatch(/ind_ie_dest = VALUES\(ind_ie_dest\)/)
    for (const col of ALL_COLUMNS.filter(c => c !== 'ind_ie_dest')) {
      expect(upd).not.toMatch(new RegExp(`\\b${col} =`))
    }
    expect(upd).toMatch(/deleted = 'N'/)
  })

  it('(T2b) marca vazia conta como ausente: fora do UPDATE', async () => {
    const res = await post({ indIeDest: '1', consumer: '' })
    expect(res.status).toBe(200)
    expect(updateClause(taxInsert())).not.toMatch(/\bconsumer =/)
  })

  it('(T2c) regime nulo enviado: regrava nulo', async () => {
    const res = await post({ indIeDest: '1', taxRegime: null })
    expect(res.status).toBe(200)
    const ins = taxInsert()
    expect(updateClause(ins)).toMatch(/tax_regime = VALUES\(tax_regime\)/)
    expect(regimeParam(ins)).toBeNull()
  })

  it('(T2d) bloco completo (o do contrato): as dez colunas no UPDATE, como antes', async () => {
    const res = await post(CONTRACT_BLOCK)
    expect(res.status).toBe(200)
    const upd = updateClause(taxInsert())
    for (const col of ALL_COLUMNS) expect(upd).toMatch(new RegExp(`\\b${col} = VALUES\\(${col}\\)`))
  })
})

describe('/customer — T3: o bloco fiscal do próprio estabelecimento não é gravado', () => {
  it('(T3a) entidade = a instituição da chave: 200, papel gravado, fiscal não, aviso no log', async () => {
    mockState.entityId = 7
    const res = await post(CONTRACT_BLOCK)
    expect(res.status).toBe(200)
    expect(taxInserts()).toEqual([])
    expect(mockEvents.some(e => /INSERT INTO tb_customer/.test(sqlOf(e)))).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('(T3b) outra entidade: o bloco é gravado', async () => {
    const res = await post(CONTRACT_BLOCK)
    expect(res.status).toBe(200)
    expect(taxInserts()).toHaveLength(1)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('/customer — sem o bloco fiscal', () => {
  it('entityTax ausente: nada em tb_entity_tax, como antes', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(taxInserts()).toEqual([])
  })
})
