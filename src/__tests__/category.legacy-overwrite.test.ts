/**
 * Q-SY24 (PROD.E4.P1) — o envio de categorias do ERP Desktop
 * (/category/sincronize) REGRAVA o tipo (kind P/S) e a posição (posit_level)
 * de uma categoria que já existe com o mesmo id: o UPDATE leva o kind do
 * payload (vazio = 'P') e o posit_level recalculado pelo pai. Vale para a
 * categoria padrão "Serviços" (kind S) de um estabelecimento Web e para a
 * categoria criada pela web em origem D com id que o ERP Desktop reusa
 * (D-PR77) — é o mesmo código. Hoje o que segura a "Serviços" do Web é a
 * chave bloqueada (D-PR73): chave inativa = 403 antes de qualquer SQL.
 * Sem banco: o pool é falso e registra cada SQL.
 */

type Ev = { kind: string; sql?: string; params?: unknown[] }
type CatRow = { posit_level: string; kind: string }
const mockEvents: Ev[] = []
const mockCats = new Map<number, CatRow>()

function mockConn() {
  const push = (kind: string, sql?: string, params?: unknown[]) => mockEvents.push({ kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      push('query', sql, params)
      const id = Number((params ?? [])[0])
      // leitura do PAI (traz o kind) e leitura da EXISTENTE (só o posit_level)
      if (/SELECT posit_level, kind FROM tb_category/.test(sql)) {
        const c = mockCats.get(id)
        return [c ? [{ posit_level: c.posit_level, kind: c.kind }] : []]
      }
      if (/SELECT posit_level FROM tb_category/.test(sql)) {
        const c = mockCats.get(id)
        return [c ? [{ posit_level: c.posit_level }] : []]
      }
      return [[]]
    }),
    beginTransaction: jest.fn(async () => push('begin')),
    commit:           jest.fn(async () => push('commit')),
    rollback:         jest.fn(async () => push('rollback')),
    release:          jest.fn(() => push('release')),
  }
}

// uma chave por caso (o middleware guarda a chave ativa em cache por 5 min)
const mockKeyActive = new Map<string, string>()
jest.mock('@shared/db/connection', () => ({
  __esModule: true,
  default: {
    getConnection: jest.fn(async () => mockConn()),
    query: jest.fn(async (sql: string, params: unknown[]) => {
      if (/tb_sync_api_key/.test(sql)) {
        const active = mockKeyActive.get(String(params[0]))
        return [active ? [{ tb_institution_id: 7, establishment_code: '001', active, schema_name: 'setes_teste' }] : []]
      }
      return [[]]
    }),
  },
}))

import request from 'supertest'
import app from '../app'

const post = (key: string, body: object, active = 'S') => {
  mockKeyActive.set(key, active)
  return request(app).post('/category/sincronize').set('X-Api-Key', key).send(body)
}
const catSql = (re: RegExp) => mockEvents.filter(e => re.test(e.sql ?? ''))
const rowUpdate = () => catSql(/^\s*UPDATE tb_category\s+SET description/)
const subtreeMove = () => catSql(/^\s*UPDATE tb_category\s+SET posit_level = CONCAT/)

beforeEach(() => {
  mockEvents.length = 0
  mockCats.clear()
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe('/category/sincronize regrava kind e posit_level da categoria existente (Q-SY24)', () => {
  it("categoria 5 gravada 'S' na raiz (a \"Serviços\") recebe o id 5 com kind vazio: o UPDATE leva kind 'P'", async () => {
    mockCats.set(5, { posit_level: '005', kind: 'S' })
    const res = await post('k-cat-kind', { id: 5, description: 'BEBIDAS', kind: '' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 5 })
    const upd = rowUpdate()
    expect(upd).toHaveLength(1)
    expect(upd[0].sql).toMatch(/kind = \?, posit_level = \?/)
    // [description, kind, posit_level, active, deleted, id, institution]
    expect(upd[0].params).toEqual(['BEBIDAS', 'P', '005', 'S', 'N', 5, 7])
    expect(mockEvents.some(e => e.kind === 'commit')).toBe(true)
  })

  it("categoria 5 gravada na raiz '005' enviada com parentId 3: o UPDATE leva posit_level '003.005' e move a subárvore", async () => {
    mockCats.set(3, { posit_level: '003', kind: 'P' })
    mockCats.set(5, { posit_level: '005', kind: 'P' })
    const res = await post('k-cat-path', { id: 5, description: 'REFRIGERANTES', kind: '', parentId: 3 })
    expect(res.status).toBe(200)
    const upd = rowUpdate()
    expect(upd).toHaveLength(1)
    expect(upd[0].params).toEqual(['REFRIGERANTES', 'P', '003.005', 'S', 'N', 5, 7])
    const move = subtreeMove()
    expect(move).toHaveLength(1)
    expect(move[0].params).toEqual(['003.005', 4, 7, '005.%'])
  })

  it('categoria nova: INSERT, sem UPDATE', async () => {
    const res = await post('k-cat-new', { id: 9, description: 'LIMPEZA', kind: 'P' })
    expect(res.status).toBe(200)
    expect(catSql(/^\s*INSERT INTO tb_category/)).toHaveLength(1)
    expect(rowUpdate()).toHaveLength(0)
  })

  it('chave inativa: 403 SYNC_KEY_INACTIVE e nenhum SQL em tb_category', async () => {
    mockCats.set(5, { posit_level: '005', kind: 'S' })
    const res = await post('k-cat-inactive', { id: 5, description: 'BEBIDAS', kind: '' }, 'N')
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ ok: false, code: 'SYNC_KEY_INACTIVE' })
    expect(catSql(/tb_category/)).toHaveLength(0)
  })
})
