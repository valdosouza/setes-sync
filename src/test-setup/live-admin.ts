/**
 * ENT.E8.P1 (D-AU28): a conta ADMINISTRATIVA dos testes vivos (só no dev). O serviço entra no banco com a conta
 * `setes_sync`, que não tem DELETE nem DDL; a limpeza dos testes vivos e as conferências do `grants.live` usam esta.
 * Sem DB_ADMIN_USER/DB_ADMIN_PASSWORD no .env o teste falha ALTO dizendo o que falta. O `src` do serviço nunca a lê
 * (cerca `grants-fence.test.ts` (v)).
 */
import dotenv from 'dotenv'
import mysql from 'mysql2/promise'

dotenv.config()

export async function adminConnection(): Promise<mysql.Connection> {
  if (!process.env.DB_ADMIN_USER) {
    throw new Error('Falta DB_ADMIN_USER/DB_ADMIN_PASSWORD no .env: a limpeza e as conferências dos testes vivos usam a '
      + 'conta administrativa (o serviço entra como setes_sync, sem DELETE nem DDL — ENT.E8.P1)')
  }
  return mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_ADMIN_USER,
    password: process.env.DB_ADMIN_PASSWORD ?? '',
  })
}
