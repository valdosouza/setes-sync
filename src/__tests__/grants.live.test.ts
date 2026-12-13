/**
 * ENT.E8.P1 (D-AU28; PADROES_BANCO §11 regra 5) — teste VIVO da conta própria do setes-sync. Usa o banco do .env e não
 * roda no `npm test`: `npm run test:grants`.
 *   - a conexão do SERVIÇO (DB_USER, que tem de ser a `setes_sync`) faz o que o sync faz e é recusada fora disso;
 *   - a ADMINISTRATIVA (DB_ADMIN_*) só acha os alvos e confere que nada ficou gravado.
 * Os comandos que fazem COMMIT implícito (CREATE TABLE, CREATE DATABASE, GRANT) rodam ANTES e fora da transação; as
 * escritas DML rodam numa transação desfeita (ROLLBACK). A entidade de teste é a 999999001.
 */
import mysql from 'mysql2/promise'
import dotenv from 'dotenv'
import { adminConnection } from '../test-setup/live-admin'
import { SERVICE_ACCOUNT, buildPlan, listSyncSchemas, readGrantsFile } from '@shared/db/grants-plan'

dotenv.config()
jest.setTimeout(60_000)

const ID = 999999001
let svc: mysql.Connection
let admin: mysql.Connection
let syncSchemas: string[]

const DENIED = /ACCESS_DENIED|DENIED_ERROR|ER_SPECIFIC_ACCESS_DENIED|ER_TABLEACCESS_DENIED|ER_COLUMNACCESS_DENIED|ER_DBACCESS_DENIED/
async function expectDenied(sql: string, params: unknown[] = []): Promise<void> {
  let code = ''
  try { await svc.query(sql, params) } catch (e: any) { code = String(e?.code ?? e?.message) }
  expect([sql, code]).toEqual([sql, expect.stringMatching(DENIED)])
}

/** Normaliza uma linha GRANT (do SHOW GRANTS ou do plano) para comparar: sem crases e com privilégios e colunas ordenados. */
function normalizeGrant(line: string): string | null {
  const m = /^GRANT (.+?) ON (.+?) TO .+$/.exec(line.replace(/`/g, '').replace(/\s+/g, ' ').trim())
  if (!m) return null
  if (m[1] === 'USAGE') return null
  const privs: string[] = []
  for (const part of m[1].match(/[A-Z ]+?(?:\([^)]*\))?(?=,|$)/g) ?? []) {
    const p = part.trim().replace(/^,\s*/, '')
    if (!p) continue
    const cols = /^(.+?)\s*\((.*)\)$/.exec(p)
    privs.push(cols ? `${cols[1].trim()} (${cols[2].split(',').map(c => c.trim()).sort().join(', ')})` : p)
  }
  return `${privs.sort().join(', ')} ON ${m[2].replace(/\\_/g, '_')}`
}

beforeAll(async () => {
  expect(process.env.DB_USER).toBe(SERVICE_ACCOUNT)
  admin = await adminConnection()
  svc = await mysql.createConnection({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD ?? '',
  })
  syncSchemas = (await listSyncSchemas(admin)).schemas
  expect(syncSchemas).toContain('setes_setes')
  // resto de uma rodada interrompida
  const [left] = await admin.query<any[]>('SELECT id FROM setes_central.tb_entity WHERE id = ?', [ID])
  expect(left).toHaveLength(0)
})

afterAll(async () => {
  try {
    // nada da rodada ficou (o ROLLBACK desfez tudo)
    for (const [t, col] of [['setes_central.tb_entity', 'id'], ['setes_central.tb_user', 'id'],
      ['setes_central.tb_institution_has_user', 'tb_user_id'], ['setes_setes.tb_customer', 'id']]) {
      const [rows] = await admin.query<any[]>(`SELECT 1 FROM ${t} WHERE ${col} = ?`, [ID])
      expect([t, rows.length]).toEqual([t, 0])
    }
  } finally {
    await svc?.end()
    await admin?.end()
  }
})

describe('conta setes_sync — quem é e o GRANT que tem', () => {
  it('a conexão do serviço é a setes_sync@%', async () => {
    const [rows] = await svc.query<any[]>('SELECT CURRENT_USER() AS u')
    expect(rows[0].u).toBe(`${SERVICE_ACCOUNT}@%`)
  })

  it('o SHOW GRANTS é exatamente o que o aplicador monta para os schemas com chave (fora de produção)', async () => {
    const [rows] = await svc.query<any[]>('SHOW GRANTS FOR CURRENT_USER()')
    const actual = rows.map(r => normalizeGrant(String(Object.values(r)[0]))).filter((x): x is string => !!x).sort()
    const plan = buildPlan(readGrantsFile(), { schemas: syncSchemas, production: false, password: 'x' })
    // o MariaDB junta numa linha só os GRANT da mesma tabela: agrega o plano por alvo antes de comparar
    const byTarget = new Map<string, Set<string>>()
    for (const st of plan) {
      const n = normalizeGrant(st.sql)
      if (!n) continue
      const [privs, target] = n.split(' ON ')
      const set = byTarget.get(target) ?? new Set<string>()
      for (const p of privs.match(/[A-Z ]+?(?:\([^)]*\))?(?=, [A-Z]|$)/g) ?? []) set.add(p.trim())
      byTarget.set(target, set)
    }
    const expected = [...byTarget].map(([target, set]) => `${[...set].sort().join(', ')} ON ${target}`).sort()
    expect(actual).toEqual(expected)
  })
})

describe('conta setes_sync — passa no que o sync faz', () => {
  it('CREATE TABLE IF NOT EXISTS da tabela de teste que já existe (fora de transação: COMMIT implícito)', async () => {
    await expect(svc.query('CREATE TABLE IF NOT EXISTS setes_central.tb_sync_test_session (id INT)')).resolves.toBeDefined()
  })

  it('cadeia, ator sem credencial, vínculo SYNC e papel no cliente — numa transação desfeita', async () => {
    await svc.beginTransaction()
    try {
      await svc.query('SELECT id FROM setes_central.tb_user WHERE id = 1 FOR UPDATE')
      await svc.query(`INSERT INTO setes_central.tb_entity (id, name_company, nick_trade, created_at, updated_at)
                       VALUES (?, 'TESTE GRANT', 'TESTE', NOW(), NOW())`, [ID])
      await svc.query(`UPDATE setes_central.tb_entity SET nick_trade = 'TESTE 2', updated_at = NOW() WHERE id = ?`, [ID])
      await svc.query(`INSERT INTO setes_central.tb_user (id, active, created_at, updated_at, deleted)
                       VALUES (?, 'N', NOW(), NOW(), 'N')`, [ID])
      await svc.query(`INSERT INTO setes_central.tb_institution_has_user
                         (tb_institution_id, tb_user_id, kind, active, created_at, updated_at, deleted)
                       VALUES (1, ?, 'SYNC', 'S', NOW(), NOW(), 'N')`, [ID])
      await svc.query(`UPDATE setes_central.tb_institution_has_user SET active = 'N', updated_at = NOW()
                        WHERE tb_institution_id = 1 AND tb_user_id = ? AND kind = 'SYNC'`, [ID])
      await svc.query(`INSERT INTO setes_setes.tb_customer (id, tb_institution_id, active, created_at, updated_at)
                       VALUES (?, 1, 'S', NOW(), NOW())`, [ID])
      await svc.query(`UPDATE setes_setes.tb_customer SET active = 'N' WHERE id = ? AND tb_institution_id = 1`, [ID])
    } finally {
      await svc.rollback()
    }
  })
})

describe('conta setes_sync — recusada fora do que o sync faz', () => {
  it('não toca a credencial nem o tipo do vínculo', async () => {
    await expectDenied('UPDATE setes_central.tb_user SET password = NULL WHERE id = ?', [ID])
    await expectDenied("UPDATE setes_central.tb_institution_has_user SET kind = 'SYNC' WHERE tb_user_id = ?", [ID])
    await expectDenied('SELECT password FROM setes_central.tb_user WHERE id = 1')
  })

  it('não escreve no registro de acesso', async () => {
    await expectDenied("INSERT INTO setes_central.tb_privilege (id, description) VALUES (999999, 'x')")
    await expectDenied('UPDATE setes_central.tb_interface SET position = position WHERE id = 1')
  })

  it('não apaga', async () => {
    await expectDenied('DELETE FROM setes_central.tb_entity WHERE id = ?', [ID])
    await expectDenied('DELETE FROM setes_setes.tb_customer WHERE id = ?', [ID])
  })

  it('não alcança schema de cliente sem chave de sync', async () => {
    const [schemas] = await admin.query<any[]>(
      `SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA
        WHERE SCHEMA_NAME LIKE 'setes\\_%' AND SCHEMA_NAME <> 'setes_central' ORDER BY SCHEMA_NAME`)
    const target = schemas.map((r: any) => r.name as string).find(n => !syncSchemas.includes(n))
    expect(target).toBeDefined()
    const [tables] = await admin.query<any[]>(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME LIMIT 1', [target])
    expect(tables).toHaveLength(1)
    await expectDenied(`SELECT 1 FROM \`${target}\`.\`${tables[0].t}\` LIMIT 1`)
  })

  it('sem DDL nem GRANT (fora de transação: COMMIT implícito)', async () => {
    await expectDenied('CREATE DATABASE setes_sync_x')
    await expectDenied('CREATE TABLE setes_central.tb_sync_x (id INT)')
    await expectDenied(`GRANT SELECT ON setes_central.tb_user TO '${SERVICE_ACCOUNT}'@'%'`)
  })
})
