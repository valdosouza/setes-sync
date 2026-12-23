/**
 * EXCL.E1.P2.T2 (conferência, PM-9) — a forma de pagamento excluída no ERP Desktop e depois
 * enviada viva volta ou não a ficar habilitada no estabelecimento (/payment-type/sincronize).
 * O teste diz o que o setes-sync FAZ hoje (ficha `projetos/setes-sync/SUBJECT/EXCL/
 * ficha-excl-e1-p2-conferencias-onda-1.md`); não muda o endpoint.
 *
 * Payloads pelo plano da exclusão lógica: a exclusão grava o ativo como inativo (A5), então chega
 * `deleted='S'` com `enable='N'`; o envio de hoje (`enable='S'` com `deleted='S'`) é variante.
 * Reviver reativa (A9): o envio vivo pode vir com `enable` 'S', 'N' ou vazio (`Ativo` vazio, que
 * conta como ausente). O Sincronizador sempre manda o campo (payment_type_send_web.pas:59).
 * Sem `idNfce` no payload: o código da NF-e é do SYNC.E10.P1.
 *
 * Sem banco: um banco falso COM ESTADO (a linha central e o vínculo do estabelecimento em memória)
 * aplica os SQL do endpoint como o MariaDB aplicaria, inclusive o ON DUPLICATE KEY do vínculo.
 */

const INSTITUTION = 7
const CENTRAL_ID = 9

type CentralRow = { id: number; description: string; deleted: string }
type LinkRow = Record<string, string | number>

const mockDb: {
  central: CentralRow[]
  links: Map<string, LinkRow>
  usedSchema: string | null
} = { central: [], links: new Map(), usedSchema: null }

const linkKey = (inst: unknown, id: unknown) => `${inst}:${id}`
const norm = (v: unknown) => String(v ?? '').trim().toUpperCase()

function mockApply(sql: string, params: unknown[] = []): unknown {
  const s = sql.replace(/\s+/g, ' ').trim()

  if (/^SELECT id, deleted FROM setes_central\.`tb_payment_types` WHERE UPPER\(TRIM\(`description`\)\)/.test(s)) {
    const hits = mockDb.central
      .filter(r => norm(r.description) === norm(params[0]))
      .sort((a, b) => Number(a.deleted === 'S') - Number(b.deleted === 'S') || a.id - b.id)
    return [hits.slice(0, 1).map(r => ({ id: r.id, deleted: r.deleted }))]
  }
  if (/^UPDATE setes_central\.`tb_payment_types` SET deleted = 'N'/.test(s)) {
    const row = mockDb.central.find(r => r.id === Number(params[0]))
    if (row) row.deleted = 'N'
    return [{ affectedRows: row ? 1 : 0 }]
  }
  if (/MAX\(id\)/.test(s)) {
    return [[{ nextId: mockDb.central.reduce((m, r) => Math.max(m, r.id), 0) + 1 }]]
  }
  if (/^INSERT INTO setes_central\.`tb_payment_types`/.test(s)) {
    mockDb.central.push({ id: Number(params[0]), description: String(params[1]), deleted: 'N' })
    return [{ affectedRows: 1 }]
  }
  const use = s.match(/^USE `([^`]+)`$/)
  if (use) { mockDb.usedSchema = use[1]; return [[]] }

  const ins = s.match(/^INSERT INTO `tb_institution_has_payment_types` \(([^)]*)\) VALUES \(.*\) ON DUPLICATE KEY UPDATE (.*)$/)
  if (ins) {
    if (mockDb.usedSchema !== 'setes_teste') throw new Error('banco falso: vínculo fora do schema do cliente')
    const cols = ins[1].split(',').map(c => c.trim().replace(/`/g, ''))
    const values: Record<string, string | number> = {}
    let p = 0
    cols.forEach(c => {
      if (c === 'created_at' || c === 'updated_at') return
      if (c === 'deleted') { values.deleted = 'N'; return }   // literal 'N' no VALUES
      values[c] = params[p++] as string | number
    })
    const key = linkKey(values.tb_institution_id, values.tb_payment_types_id)
    const existing = mockDb.links.get(key)
    if (!existing) {
      mockDb.links.set(key, values)
      return [{ affectedRows: 1 }]
    }
    for (const part of ins[2].split(',').map(x => x.trim())) {
      const lit = part.match(/^`?(\w+)`? = '([^']*)'$/)
      const fromValues = part.match(/^`(\w+)` = VALUES\(`\w+`\)$/)
      if (lit) existing[lit[1]] = lit[2]
      else if (fromValues) existing[fromValues[1]] = values[fromValues[1]]
    }
    return [{ affectedRows: 2 }]
  }
  if (/tb_institution_has_payment_types|tb_payment_types/.test(s)) {
    throw new Error(`banco falso: SQL não previsto: ${s}`)
  }
  return [[]]
}

function mockConn() {
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => mockApply(sql, params)),
    beginTransaction: jest.fn(async () => undefined),
    commit:           jest.fn(async () => undefined),
    rollback:         jest.fn(async () => undefined),
    release:          jest.fn(() => undefined),
    destroy:          jest.fn(() => undefined),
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

let keySeq = 0
const post = (payload: object) =>
  request(app).post('/payment-type/sincronize').set('X-Api-Key', `k-excl-pt-${++keySeq}`)
    .send({ description: 'CARTAO CREDITO', ...payload })

const link = () => mockDb.links.get(linkKey(INSTITUTION, CENTRAL_ID))

beforeEach(() => {
  mockDb.central = [{ id: CENTRAL_ID, description: 'CARTAO CREDITO', deleted: 'N' }]
  mockDb.links = new Map([[linkKey(INSTITUTION, CENTRAL_ID),
    { tb_institution_id: INSTITUTION, tb_payment_types_id: CENTRAL_ID, enable: 'S', deleted: 'N' }]])
  mockDb.usedSchema = null
})

/** (a) — a exclusão chega e desabilita o vínculo. */
async function excluir(enable: 'S' | 'N') {
  const res = await post({ enable, deleted: 'S' })
  expect(res.status).toBe(200)
  expect(res.body.id).toBe(CENTRAL_ID)
}

describe('EXCL.E1.P2.T2 — forma de pagamento excluída e depois enviada viva', () => {
  it.each(['N', 'S'] as const)(
    '(a) exclusão com enable %p (A5 = N; S é o envio de hoje): vínculo desabilitado e vivo; linha central intocada',
    async enable => {
      await excluir(enable)
      expect(link()).toMatchObject({ enable: 'N', deleted: 'N' })
      expect(mockDb.central).toEqual([{ id: CENTRAL_ID, description: 'CARTAO CREDITO', deleted: 'N' }])
    })

  it('(b) reenviada viva com enable S: VOLTA habilitada — mesma linha central, mesmo vínculo', async () => {
    await excluir('N')
    const res = await post({ enable: 'S', deleted: 'N' })
    expect(res.status).toBe(200)
    expect(res.body.id).toBe(CENTRAL_ID)
    expect(mockDb.central).toHaveLength(1)
    expect(mockDb.links.size).toBe(1)
    expect(link()).toMatchObject({ enable: 'S', deleted: 'N' })
  })

  it('(c) reenviada viva com enable N: segue desabilitada', async () => {
    await excluir('N')
    const res = await post({ enable: 'N', deleted: 'N' })
    expect(res.status).toBe(200)
    expect(link()).toMatchObject({ enable: 'N', deleted: 'N' })
  })

  it("(d) reenviada viva com enable vazio (Ativo vazio = ausente): segue desabilitada", async () => {
    await excluir('N')
    const res = await post({ enable: '', deleted: 'N' })
    expect(res.status).toBe(200)
    expect(link()).toMatchObject({ enable: 'N', deleted: 'N' })
  })
})
