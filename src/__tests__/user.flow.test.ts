/**
 * ENT.E8.P1 (D-AU28) — /user/sincronize, vínculo institution × user:
 *  - o sync só ESCREVE em linha kind='SYNC'. Com o gatilho de lista positiva da janela da A2
 *    (D-AU27, BEFORE UPDATE exige NEW e OLD 'SYNC'), até um UPDATE "sem efeito" numa linha de
 *    usuário web seria recusado — por isso a linha é lida antes e a de outro kind não é tocada;
 *  - o tb_user novo nasce sem citar `password` nem `activation_key` (padrão NULL): a conta
 *    `setes_sync` não tem privilégio nessas colunas.
 * Sem banco: pool e conexão falsos; o motor da cadeia (saveSyncEntity) é simulado.
 */

type Ev = { conn: number; kind: string; sql?: string; params?: unknown[] }
const mockEvents: Ev[] = []
const mockState: { connSeq: number; entityId: number; linkKind: string | null; userExists: boolean } =
  { connSeq: 0, entityId: 50, linkKind: null, userExists: false }

function mockConn() {
  const id = ++mockState.connSeq
  const push = (kind: string, sql?: string, params?: unknown[]) => mockEvents.push({ conn: id, kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      push('query', sql, params)
      if (/^\s*SELECT[\s\S]*FROM setes_central\.tb_institution_has_user/.test(sql)) {
        return [mockState.linkKind === null ? [] : [{ kind: mockState.linkKind }]]
      }
      if (/^\s*SELECT[\s\S]*FROM setes_central\.tb_user\b/.test(sql)) {
        return [mockState.userExists ? [{ id: mockState.entityId }] : []]
      }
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

jest.mock('../modules/sync/sync.entity', () => ({
  ...jest.requireActual('../modules/sync/sync.entity'),
  saveSyncEntity: jest.fn(async () => ({ entityId: mockState.entityId })),
}))

import request from 'supertest'
import app from '../app'

const sqlOf = (e: Ev) => e.sql ?? ''
const LINK = 'setes_central.tb_institution_has_user'
const linkSql = () => mockEvents.filter(e => sqlOf(e).includes(LINK)).map(sqlOf)
const linkInserts = () => linkSql().filter(s => /^\s*INSERT/.test(s))
const linkUpdates = () => linkSql().filter(s => /^\s*UPDATE/.test(s))
const linkSelectsForUpdate = () => linkSql().filter(s => /^\s*SELECT/.test(s) && /FOR UPDATE/.test(s))
const indexOfSql = (pred: (s: string) => boolean) => mockEvents.findIndex(e => pred(sqlOf(e)))

beforeEach(() => {
  mockEvents.length = 0
  mockState.connSeq = 0
  mockState.entityId = 50
  mockState.linkKind = null
  mockState.userExists = false
})

let keySeq = 0
const post = (user: object = { active: 'S' }, deleted?: 'S' | 'N') =>
  request(app).post('/user/sincronize').set('X-Api-Key', `k-user-${++keySeq}`).send({
    personType: 'N',
    entity: { nameCompany: 'USUARIO TESTE' },
    user,
    ...(deleted ? { deleted } : {}),
  })

describe('/user — o vínculo só é escrito em linha kind SYNC (D-AU28)', () => {
  it('(a) sem vínculo: lê a linha com FOR UPDATE e insere com SYNC, sem ON DUPLICATE KEY', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(linkSelectsForUpdate()).toHaveLength(1)
    const ins = linkInserts()
    expect(ins).toHaveLength(1)
    const insEv = mockEvents.find(e => sqlOf(e) === ins[0])!
    expect(ins[0].includes("'SYNC'") || (insEv.params ?? []).includes('SYNC')).toBe(true)
    expect(ins[0]).not.toMatch(/ON DUPLICATE KEY/i)
    expect(linkUpdates()).toHaveLength(0)
    // a leitura vem antes da escrita
    expect(indexOfSql(s => s.includes(LINK) && /^\s*SELECT/.test(s) && /FOR UPDATE/.test(s)))
      .toBeLessThan(indexOfSql(s => s.includes(LINK) && /^\s*INSERT/.test(s)))
  })

  it('(b) vínculo SYNC: um UPDATE com kind = SYNC no WHERE, nenhum INSERT', async () => {
    mockState.linkKind = 'SYNC'
    mockState.userExists = true
    const res = await post({ active: 'N' }, 'S')
    expect(res.status).toBe(200)
    expect(linkInserts()).toHaveLength(0)
    const upd = linkUpdates()
    expect(upd).toHaveLength(1)
    const where = upd[0].split(/\bWHERE\b/i)[1] ?? ''
    expect(where).toMatch(/kind\s*=\s*'SYNC'/)
    const updEv = mockEvents.find(e => sqlOf(e) === upd[0])!
    expect(updEv.params).toEqual(expect.arrayContaining(['N', 'S', 7, 50]))
  })

  it.each(['user', 'admin', 'super'])('(c) vínculo de usuário web (kind %p): nenhuma escrita no vínculo, 200', async kind => {
    mockState.linkKind = kind
    mockState.userExists = true
    const res = await post({ active: 'N' }, 'S')
    expect(res.status).toBe(200)
    expect(linkInserts()).toHaveLength(0)
    expect(linkUpdates()).toHaveLength(0)
  })

  it('(d) tb_user novo nasce sem citar password nem activation_key', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    const ins = mockEvents.map(sqlOf).filter(s => /^\s*INSERT INTO setes_central\.tb_user\b/.test(s))
    expect(ins).toHaveLength(1)
    expect(ins[0]).not.toMatch(/password|activation_key/)
  })
})
