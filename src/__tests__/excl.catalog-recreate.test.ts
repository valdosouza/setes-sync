/**
 * EXCL.E1.P2.T3 (conferência, PM-9) — a marca, a embalagem e a medida excluídas e recriadas no
 * ERP Desktop (código local novo, que o sync descarta) caem ou não na mesma linha da web, e em
 * que estado ela fica. O teste diz o que o setes-sync FAZ hoje (ficha `projetos/setes-sync/
 * SUBJECT/EXCL/ficha-excl-e1-p2-conferencias-onda-1.md`); não muda os endpoints.
 *
 * A chave do catálogo central (D17, D-SY10): marca e embalagem pela DESCRIÇÃO, medida pela
 * ABREVIAÇÃO. A medida não tem ativo no contrato: o ativo do vínculo vem só do `deleted`.
 * Extras: (d) responde o §12 do plano (o envio do produto reativa o vínculo excluído?), pela
 * chamada exata do /merchandise (`ensureAndLinkCatalogItem` sem atributos, merchandise.ts:302-304),
 * sem passar pelo endpoint do produto; (e) ligado à A9 (linha central morta é revivida).
 *
 * Sem banco: um banco falso COM ESTADO (linhas centrais e vínculos em memória) responde aos dois
 * caminhos do catálogo — o `pool.query` (leitura da viva e o vínculo) e a conexão dedicada da trava
 * nomeada (GET_LOCK com ok = 1, dedupe, revive ou MAX(id) + INSERT, RELEASE_LOCK).
 */

type Table = 'tb_brand' | 'tb_package' | 'tb_measure'
type CentralRow = Record<string, string | number | null>
type LinkRow = Record<string, string | number>

const INSTITUTION = 7
const SCHEMA = 'setes_teste'

const mockDb: { central: Record<string, CentralRow[]>; links: Map<string, LinkRow> } =
  { central: {}, links: new Map() }

const norm = (v: unknown) => String(v ?? '').trim().toUpperCase()
const rowsOf = (t: string) => (mockDb.central[t] ??= [])

function mockFind(table: string, key: string, value: unknown, onlyLive: boolean): CentralRow[] {
  return rowsOf(table)
    .filter(r => norm(r[key]) === norm(value) && (!onlyLive || r.deleted === 'N'))
    .sort((a, b) => Number(a.deleted === 'S') - Number(b.deleted === 'S') || Number(a.id) - Number(b.id))
}

function mockApply(sql: string, params: unknown[] = []): unknown {
  const s = sql.replace(/\s+/g, ' ').trim()
  if (/^SET /.test(s)) return [[]]
  if (/GET_LOCK/.test(s)) return [[{ ok: 1 }]]
  if (/RELEASE_LOCK/.test(s)) return [[{ ok: 1 }]]

  let m = s.match(/^SELECT id FROM setes_central\.`(\w+)` WHERE UPPER\(TRIM\(`(\w+)`\)\).* AND deleted = 'N'/)
  if (m) return [mockFind(m[1], m[2], params[0], true).slice(0, 1).map(r => ({ id: r.id }))]

  m = s.match(/^SELECT id, deleted FROM setes_central\.`(\w+)` WHERE UPPER\(TRIM\(`(\w+)`\)\)/)
  if (m) return [mockFind(m[1], m[2], params[0], false).slice(0, 1).map(r => ({ id: r.id, deleted: r.deleted }))]

  m = s.match(/^UPDATE setes_central\.`(\w+)` SET deleted = 'N', updated_at = NOW\(\) WHERE id = \?$/)
  if (m) {
    const row = rowsOf(m[1]).find(r => Number(r.id) === Number(params[0]))
    if (row) row.deleted = 'N'
    return [{ affectedRows: row ? 1 : 0 }]
  }
  m = s.match(/^SELECT COALESCE\(MAX\(id\), 0\) \+ 1 AS nextId FROM setes_central\.`(\w+)`/)
  if (m) return [[{ nextId: rowsOf(m[1]).reduce((acc, r) => Math.max(acc, Number(r.id)), 0) + 1 }]]

  m = s.match(/^INSERT INTO setes_central\.`(\w+)` \(([^)]*)\) VALUES/)
  if (m) {
    const cols = m[2].split(',').map(c => c.trim().replace(/`/g, '')).filter(c => c !== 'created_at' && c !== 'updated_at')
    const row: CentralRow = { deleted: 'N' }
    cols.forEach((c, i) => { row[c] = params[i] as string | number | null })
    rowsOf(m[1]).push(row)
    return [{ affectedRows: 1 }]
  }

  m = s.match(/^INSERT INTO `(\w+)`\.`(tb_institution_has_\w+)` \(([^)]*)\) VALUES \(.*\) ON DUPLICATE KEY UPDATE (.*)$/)
  if (m) {
    if (m[1] !== SCHEMA) throw new Error('banco falso: vínculo fora do schema do cliente')
    const cols = m[3].split(',').map(c => c.trim().replace(/`/g, ''))
    const values: LinkRow = {}
    let p = 0
    cols.forEach(c => {
      if (c === 'created_at' || c === 'updated_at') return
      if (c === 'deleted') { values.deleted = 'N'; return }    // literal 'N' no VALUES
      values[c] = params[p++] as string | number
    })
    const fk = cols.find(c => /^tb_(brand|package|measure)_id$/.test(c))!
    const key = `${m[2]}:${values.tb_institution_id}:${values[fk]}`
    const existing = mockDb.links.get(key)
    if (!existing) {
      if (values.active === undefined) values.active = 'S'      // padrão da coluna
      mockDb.links.set(key, values)
      return [{ affectedRows: 1 }]
    }
    for (const part of m[4].split(',').map(x => x.trim())) {
      const lit = part.match(/^`?(\w+)`? = '([^']*)'$/)
      const fromValues = part.match(/^`(\w+)` = VALUES\(`\w+`\)$/)
      if (lit) existing[lit[1]] = lit[2]
      else if (fromValues) existing[fromValues[1]] = values[fromValues[1]]
    }
    return [{ affectedRows: 2 }]
  }
  if (/setes_central|tb_institution_has_/.test(s)) throw new Error(`banco falso: SQL não previsto: ${s}`)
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
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      if (/tb_sync_api_key/.test(sql)) {
        return [[{ tb_institution_id: 7, establishment_code: '001', active: 'S', schema_name: 'setes_teste' }]]
      }
      return mockApply(sql, params)
    }),
  },
}))

import request from 'supertest'
import app from '../app'
import { ensureAndLinkCatalogItem } from '@modules/sync/sync.catalog'

interface Case {
  table: Table
  path: string
  hasTable: string
  fk: string
  /** O cadastro no ERP Desktop: o `MRC_CODIGO`/`EMB_CODIGO`/`MED_CODIGO` não vai no payload. */
  payload: Record<string, unknown>
  /** A chave do dedupe, para a chamada do /merchandise. */
  input: { description?: string; abbreviation?: string }
}

const CASES: Case[] = [
  { table: 'tb_brand',   path: '/brand/sincronize',   hasTable: 'tb_institution_has_brand',   fk: 'tb_brand_id',
    payload: { description: 'ACME' }, input: { description: 'ACME' } },
  { table: 'tb_package', path: '/package/sincronize', hasTable: 'tb_institution_has_package', fk: 'tb_package_id',
    payload: { description: 'CAIXA', abbreviation: 'CX' }, input: { description: 'CAIXA', abbreviation: 'CX' } },
  { table: 'tb_measure', path: '/measure/sincronize', hasTable: 'tb_institution_has_measure', fk: 'tb_measure_id',
    payload: { description: 'QUILOGRAMA', abbreviation: 'KG', escale: 3 }, input: { description: 'QUILOGRAMA', abbreviation: 'KG' } },
]

let keySeq = 0
const post = (c: Case, payload: Record<string, unknown>) =>
  request(app).post(c.path).set('X-Api-Key', `k-excl-cat-${++keySeq}`).send(payload)

const linkOf = (c: Case, id: unknown) => mockDb.links.get(`${c.hasTable}:${INSTITUTION}:${id}`)

beforeEach(() => {
  mockDb.central = {}
  mockDb.links = new Map()
})

/** O item já sincronizado e vivo: linha central 1 e vínculo ativo. */
async function sincronizadoVivo(c: Case): Promise<number> {
  const res = await post(c, { ...c.payload, deleted: 'N' })
  expect(res.status).toBe(200)
  expect(rowsOf(c.table)).toHaveLength(1)
  expect(linkOf(c, res.body.id)).toMatchObject({ active: 'S', deleted: 'N' })
  return res.body.id
}

describe.each(CASES)('EXCL.E1.P2.T3 — $table excluído e recriado no ERP Desktop', c => {
  it('(a) excluído: o vínculo fica inativo (active = N, deleted = N); a linha central segue viva', async () => {
    const id = await sincronizadoVivo(c)
    const res = await post(c, { ...c.payload, deleted: 'S' })
    expect(res.status).toBe(200)
    expect(res.body.id).toBe(id)
    expect(linkOf(c, id)).toMatchObject({ active: 'N', deleted: 'N' })
    expect(rowsOf(c.table)).toEqual([expect.objectContaining({ id, deleted: 'N' })])
  })

  it('(b) recriado com a mesma chave: cai na MESMA linha central, sem linha nova, e o vínculo volta ativo', async () => {
    const id = await sincronizadoVivo(c)
    await post(c, { ...c.payload, deleted: 'S' })
    const res = await post(c, { ...c.payload, deleted: 'N' })   // o código local novo não viaja
    expect(res.status).toBe(200)
    expect(res.body.id).toBe(id)
    expect(rowsOf(c.table)).toHaveLength(1)
    expect(mockDb.links.size).toBe(1)
    expect(linkOf(c, id)).toMatchObject({ active: 'S', deleted: 'N' })
  })

  it('(d) extra (§12 do plano) — o envio do produto que cita o item excluído NÃO reativa o vínculo', async () => {
    const id = await sincronizadoVivo(c)
    await post(c, { ...c.payload, deleted: 'S' })
    const item = await ensureAndLinkCatalogItem(c.table, SCHEMA, INSTITUTION, c.input)
    expect(item.id).toBe(id)
    expect(rowsOf(c.table)).toHaveLength(1)
    expect(linkOf(c, id)).toMatchObject({ active: 'N', deleted: 'N' })
  })

  it('(e) extra (A9) — linha central morta e envio vivo com a mesma chave: a mesma linha é revivida', async () => {
    rowsOf(c.table).push({ id: 4, description: String(c.payload.description),
      abbreviation: (c.payload.abbreviation as string | undefined) ?? null, deleted: 'S' })
    const res = await post(c, { ...c.payload, deleted: 'N' })
    expect(res.status).toBe(200)
    expect(res.body.id).toBe(4)
    expect(rowsOf(c.table)).toEqual([expect.objectContaining({ id: 4, deleted: 'N' })])
    expect(linkOf(c, 4)).toMatchObject({ active: 'S', deleted: 'N' })
  })
})

describe('EXCL.E1.P2.T3 — medida recriada com a mesma descrição e outra abreviação', () => {
  it('(c) a chave é a abreviação: cai numa linha central NOVA; o vínculo antigo segue inativo', async () => {
    const c = CASES[2]
    const id = await sincronizadoVivo(c)
    await post(c, { ...c.payload, deleted: 'S' })
    const res = await post(c, { description: 'QUILOGRAMA', abbreviation: 'KGS', escale: 3, deleted: 'N' })
    expect(res.status).toBe(200)
    expect(res.body.id).not.toBe(id)
    expect(rowsOf(c.table)).toHaveLength(2)
    expect(linkOf(c, id)).toMatchObject({ active: 'N', deleted: 'N' })
    expect(linkOf(c, res.body.id)).toMatchObject({ active: 'S', deleted: 'N' })
  })
})
