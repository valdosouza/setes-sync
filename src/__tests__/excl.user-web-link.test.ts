/**
 * EXCL.E1.P2.T1 (conferência, PM-9) — o usuário do ERP Desktop que chega com `deleted = 'S'`
 * pelo /user/sincronize: o que acontece com o vínculo institution × user e com o tb_user.
 * O teste diz o que o setes-sync FAZ hoje (ficha `projetos/setes-sync/SUBJECT/EXCL/
 * ficha-excl-e1-p2-conferencias-onda-1.md`); não muda o endpoint.
 *
 * Payloads pelo plano da exclusão lógica (A5: a exclusão grava o ativo como inativo, então chega
 * `deleted='S'` com `user.active='N'`); o envio de hoje (`user.active='S'` com `deleted='S'`) é variante.
 *
 * Sem banco: um banco falso COM ESTADO (tb_user e o vínculo em memória) que aplica os SQL do
 * endpoint como o MariaDB aplicaria, inclusive o `AND kind = 'SYNC'` do WHERE do UPDATE.
 * O motor da cadeia (saveSyncEntity) é simulado, como em user.flow.test.ts.
 */

const ENTITY = 50
const INSTITUTION = 7

type UserRow = { id: number; active: string; deleted: string }
type LinkRow = { kind: string; active: string; deleted: string }

const mockDb: {
  users: Map<number, UserRow>
  links: Map<string, LinkRow>
  linkWrites: string[]
  userWrites: string[]
} = { users: new Map(), links: new Map(), linkWrites: [], userWrites: [] }

const linkKey = (inst: unknown, user: unknown) => `${inst}:${user}`

function mockApply(sql: string, params: unknown[] = []): unknown {
  const s = sql.replace(/\s+/g, ' ').trim()

  if (/^SELECT id FROM setes_central\.tb_user WHERE id = \?/.test(s)) {
    const row = mockDb.users.get(Number(params[0]))
    return [row ? [{ id: row.id }] : []]
  }
  if (/^INSERT INTO setes_central\.tb_user \(id, active, created_at, updated_at, deleted\) VALUES \(\?, 'N', NOW\(\), NOW\(\), 'N'\)$/.test(s)) {
    mockDb.userWrites.push(s)
    mockDb.users.set(Number(params[0]), { id: Number(params[0]), active: 'N', deleted: 'N' })
    return [{ affectedRows: 1 }]
  }
  if (/setes_central\.tb_user\b/.test(s) && /^(INSERT|UPDATE|DELETE)/.test(s)) {
    mockDb.userWrites.push(s)
    throw new Error(`banco falso: escrita não prevista em tb_user: ${s}`)
  }

  if (/^SELECT kind FROM setes_central\.tb_institution_has_user WHERE tb_institution_id = \? AND tb_user_id = \?/.test(s)) {
    const row = mockDb.links.get(linkKey(params[0], params[1]))
    return [row ? [{ kind: row.kind }] : []]
  }
  if (/^INSERT INTO setes_central\.tb_institution_has_user \(tb_institution_id, tb_user_id, kind, active, created_at, updated_at, deleted\) VALUES \(\?, \?, 'SYNC', \?, NOW\(\), NOW\(\), \?\)$/.test(s)) {
    mockDb.linkWrites.push(s)
    const key = linkKey(params[0], params[1])
    if (mockDb.links.has(key)) throw new Error('banco falso: chave duplicada no vínculo')
    mockDb.links.set(key, { kind: 'SYNC', active: String(params[2]), deleted: String(params[3]) })
    return [{ affectedRows: 1 }]
  }
  if (/^UPDATE setes_central\.tb_institution_has_user SET active = \?, deleted = \?, updated_at = NOW\(\) WHERE tb_institution_id = \? AND tb_user_id = \? AND kind = 'SYNC'$/.test(s)) {
    mockDb.linkWrites.push(s)
    const row = mockDb.links.get(linkKey(params[2], params[3]))
    if (row && row.kind === 'SYNC') {
      row.active = String(params[0])
      row.deleted = String(params[1])
      return [{ affectedRows: 1 }]
    }
    return [{ affectedRows: 0 }]
  }
  if (/tb_institution_has_user/.test(s)) {
    mockDb.linkWrites.push(s)
    throw new Error(`banco falso: SQL não previsto no vínculo: ${s}`)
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

jest.mock('../modules/sync/sync.entity', () => ({
  ...jest.requireActual('../modules/sync/sync.entity'),
  saveSyncEntity: jest.fn(async () => ({ entityId: 50 })),
}))

import request from 'supertest'
import app from '../app'

beforeEach(() => {
  mockDb.users.clear()
  mockDb.links.clear()
  mockDb.linkWrites.length = 0
  mockDb.userWrites.length = 0
})

let keySeq = 0
const post = (active: 'S' | 'N', deleted: 'S' | 'N') =>
  request(app).post('/user/sincronize').set('X-Api-Key', `k-excl-user-${++keySeq}`).send({
    personType: 'N',
    entity: { nameCompany: 'USUARIO TESTE' },
    user: { active },
    deleted,
  })

const seedUser = (deleted: 'S' | 'N' = 'N') =>
  mockDb.users.set(ENTITY, { id: ENTITY, active: 'N', deleted })
const seedLink = (kind: string, active: 'S' | 'N', deleted: 'S' | 'N') =>
  mockDb.links.set(linkKey(INSTITUTION, ENTITY), { kind, active, deleted })
const link = () => mockDb.links.get(linkKey(INSTITUTION, ENTITY))
const user = () => mockDb.users.get(ENTITY)

describe('EXCL.E1.P2.T1 — usuário que chega excluído (deleted = S)', () => {
  it.each(['user', 'admin', 'super'])(
    '(a) vínculo de usuário web (kind %p) NÃO recebe a exclusão: vínculo vivo e ativo, nenhuma escrita nele, tb_user intocado',
    async kind => {
      seedUser('N')
      seedLink(kind, 'S', 'N')
      for (const active of ['N', 'S'] as const) {        // A5 e o envio de hoje
        const res = await post(active, 'S')
        expect(res.status).toBe(200)
        expect(link()).toEqual({ kind, active: 'S', deleted: 'N' })
      }
      expect(mockDb.linkWrites).toEqual([])
      expect(mockDb.userWrites).toEqual([])
      expect(user()).toEqual({ id: ENTITY, active: 'N', deleted: 'N' })
    })

  it('(b) vínculo SYNC recebe a exclusão: deleted = S e o active do payload; tb_user intocado', async () => {
    seedUser('N')
    seedLink('SYNC', 'S', 'N')
    const res = await post('N', 'S')                      // A5
    expect(res.status).toBe(200)
    expect(link()).toEqual({ kind: 'SYNC', active: 'N', deleted: 'S' })
    expect(mockDb.userWrites).toEqual([])
    expect(user()).toEqual({ id: ENTITY, active: 'N', deleted: 'N' })
  })

  it('(b) variante do envio de hoje: vínculo SYNC fica deleted = S com active = S', async () => {
    seedUser('N')
    seedLink('SYNC', 'S', 'N')
    const res = await post('S', 'S')
    expect(res.status).toBe(200)
    expect(link()).toEqual({ kind: 'SYNC', active: 'S', deleted: 'S' })
  })

  it('(c) reenviado vivo: o vínculo SYNC REVIVE (deleted = N); o tb_user excluído NÃO revive', async () => {
    seedUser('S')
    seedLink('SYNC', 'N', 'S')
    const res = await post('S', 'N')
    expect(res.status).toBe(200)
    expect(link()).toEqual({ kind: 'SYNC', active: 'S', deleted: 'N' })
    expect(mockDb.userWrites).toEqual([])
    expect(user()).toEqual({ id: ENTITY, active: 'N', deleted: 'S' })
  })

  it('(d) extra — usuário novo que já chega excluído: vínculo SYNC nasce deleted = S; tb_user nasce vivo e sem login', async () => {
    const res = await post('N', 'S')
    expect(res.status).toBe(200)
    expect(link()).toEqual({ kind: 'SYNC', active: 'N', deleted: 'S' })
    expect(user()).toEqual({ id: ENTITY, active: 'N', deleted: 'N' })
  })
})
