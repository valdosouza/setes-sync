/**
 * SETES-SYNC#12 no MySQL de verdade: `completeEmptyNfceCode` completa o código da
 * NF-e só na linha central vazia e nunca troca um código existente. Tudo corre
 * numa transação DESFEITA no fim (ROLLBACK): nenhuma linha de prova fica no
 * catálogo central, que é de todos os clientes. Sem banco, falha na conexão
 * (como integration.test.ts e sync.entity.test.ts).
 */
import { PoolConnection } from 'mysql2/promise'
import pool from '@shared/db/connection'
import { completeEmptyNfceCode } from '@modules/sync/endpoints/paymenttype'

let conn: PoolConnection | undefined

beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => undefined) })
afterEach(async () => {
  jest.restoreAllMocks()
  if (conn) {
    await conn.rollback()
    conn.release()
    conn = undefined
  }
})
afterAll(async () => { await pool.end() })

/** Cria, DENTRO da transação, uma linha central de prova e devolve o id. */
async function testRow(c: PoolConnection, suffix: string, idNfce: string | null): Promise<number> {
  const [rows] = await c.query<any[]>(
    'SELECT COALESCE(MAX(id), 0) + 1 AS nextId FROM setes_central.tb_payment_types FOR UPDATE')
  const id = Number(rows[0].nextId)
  await c.query(
    `INSERT INTO setes_central.tb_payment_types (id, description, id_nfce, created_at, updated_at)
     VALUES (?, ?, ?, NOW(), NOW())`,
    [id, `TESTE SYNC E10 ${Date.now()} ${suffix}`, idNfce])
  return id
}

async function storedNfce(c: PoolConnection, id: number): Promise<string | null> {
  const [rows] = await c.query<any[]>('SELECT id_nfce FROM setes_central.tb_payment_types WHERE id = ?', [id])
  return rows[0].id_nfce
}

describe('completeEmptyNfceCode no banco (transação desfeita)', () => {
  it('(g) linha central com o código nulo recebe o código que veio', async () => {
    conn = await pool.getConnection()
    await conn.beginTransaction()
    const id = await testRow(conn, 'A', null)
    await completeEmptyNfceCode(conn, id, '04', 'TESTE A')
    expect(await storedNfce(conn, id)).toBe('04')
  })

  it('(h) linha central com código nunca é trocada', async () => {
    conn = await pool.getConnection()
    await conn.beginTransaction()
    const id = await testRow(conn, 'B', '01')
    await completeEmptyNfceCode(conn, id, '04', 'TESTE B')
    expect(await storedNfce(conn, id)).toBe('01')
  })
})
