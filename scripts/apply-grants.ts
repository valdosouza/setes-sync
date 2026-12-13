/**
 * Aplicador da conta própria do setes-sync (setes-sync:ENT.E8.P1; D-AU28) — cria a conta `setes_sync` e dá o GRANT
 * documentado em `ops/grants.sql`: o central e um bloco por schema de cliente com chave de sync.
 *
 * USO (na pasta do projeto):
 *   npm run grants:apply                       ensaio: mostra o SQL (senha como ***) e não grava nada
 *   npm run grants:apply -- --vai              aplica (dev)
 *   npm run grants:apply -- --producao --vai   aplica sem a seção "somente fora de produção"
 *   npm run grants:apply -- --trocar-senha --vai   também troca a senha de uma conta que já existe
 *
 * Contas (do .env no dev; na produção, só no ambiente do comando — nunca no .env do serviço):
 *   DB_ADMIN_USER / DB_ADMIN_PASSWORD   a conta administrativa que cria a conta e dá o GRANT;
 *   DB_USER / DB_PASSWORD               a conta do serviço (`setes_sync`) e a senha dela, que o Valdo põe.
 * Nenhuma senha é impressa. Rodar de novo é seguro: conta existente mantém a senha; o GRANT só soma.
 * Cliente novo: rodar uma vez, no ato de cadastrar a chave em `tb_sync_api_key`.
 */
import dotenv from 'dotenv'
import mysql from 'mysql2/promise'
import {
  SERVICE_ACCOUNT, assertAccounts, buildPlan, listSyncSchemas, maskSecret, parseApplyArgs, readGrantsFile,
} from '../src/shared/db/grants-plan'

dotenv.config()

async function main(): Promise<number> {
  const args = parseApplyArgs(process.argv.slice(2))
  const env = {
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    adminUser: process.env.DB_ADMIN_USER, adminPassword: process.env.DB_ADMIN_PASSWORD,
  }
  assertAccounts(env)
  const sections = readGrantsFile()
  const admin = await mysql.createConnection({
    host: env.host, port: env.port, user: env.adminUser, password: env.adminPassword ?? '',
  })
  try {
    // Uma conexão por `localhost` cairia numa conta anônima ou em `setes_sync@localhost` antes do `@'%'`.
    const [accounts] = await admin.query<any[]>(
      `SELECT User AS user, Host AS host FROM mysql.user WHERE User IN (?, '')`, [SERVICE_ACCOUNT])
    const blocking = accounts.filter(a => a.user === '' || a.host !== '%')
    const exists = accounts.some(a => a.user === SERVICE_ACCOUNT && a.host === '%')
    if (blocking.length) {
      console.error('PARE: há conta que tomaria a conexão antes da setes_sync@%:',
        blocking.map(a => `'${a.user}'@'${a.host}'`).join(', '))
      return 2
    }
    const { schemas, skipped } = await listSyncSchemas(admin)
    const plan = buildPlan(sections, {
      schemas, production: args.production, password: env.password!, changePassword: args.changePassword,
    })

    console.log(`Conta ${SERVICE_ACCOUNT}@%: ${exists ? 'já existe (a senha fica como está' + (args.changePassword ? ', mas --trocar-senha a troca)' : ')') : 'será criada'}`)
    console.log(`Schemas de cliente com chave: ${schemas.join(', ') || '(nenhum)'}`)
    for (const s of skipped) console.log(`  pulado: ${JSON.stringify(s.name)} — ${s.reason}`)
    console.log(`Modo: ${args.production ? 'PRODUÇÃO (sem a seção de teste)' : 'fora de produção'}${args.apply ? '' : ' — ENSAIO, nada é gravado'}`)
    for (const st of plan) console.log(`${st.display};`)

    if (!args.apply) { console.log('\nEnsaio. Para aplicar: npm run grants:apply -- --vai'); return 0 }
    for (const st of plan) {
      try {
        await admin.query(st.sql, st.params)
      } catch (err) {
        // a mensagem do motor pode citar o trecho do comando ("near '…'"): a senha nunca sai
        const msg = maskSecret(err instanceof Error ? err.message : String(err), env.password!)
        throw new Error(`Falhou em: ${st.display}\n${msg}`)
      }
    }
    console.log(`\nAplicado: ${plan.length} comandos.`)
    return 0
  } finally {
    await admin.end()
  }
}

if (require.main === module) {
  main().then(code => process.exit(code)).catch(err => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
