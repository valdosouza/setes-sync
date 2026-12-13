/**
 * A conta própria do setes-sync no banco (setes-sync:ENT.E8.P1; D-AU28): as partes PURAS do aplicador
 * `scripts/apply-grants.ts` — ler `ops/grants.sql`, validar o schema de cliente, montar o SQL — e a lista dos schemas
 * com chave de sync. O serviço não usa nada daqui; quem chama é o aplicador (com a conta administrativa, que este
 * arquivo nunca lê) e o teste vivo `grants.live.test.ts`.
 */
import fs from 'fs'
import path from 'path'

export const SERVICE_ACCOUNT = 'setes_sync'
export const GRANTS_FILE = path.resolve(__dirname, '../../../ops/grants.sql')
const PASSWORD_MARK = '<SENHA_SETES_SYNC>'
const SCHEMA_MARK = '__SCHEMA__'

export type GrantsSection = 'conta' | 'central' | 'somente-fora-de-producao' | 'por-schema'
export type Statement = { sql: string; params: unknown[]; display: string }

export type ApplyArgs = { apply: boolean; production: boolean; changePassword: boolean }

export function parseApplyArgs(argv: string[]): ApplyArgs {
  const known = new Set(['--vai', '--producao', '--trocar-senha'])
  const unknown = argv.filter(a => !known.has(a))
  if (unknown.length) throw new Error(`Argumento desconhecido: ${unknown.join(' ')} (use --vai, --producao, --trocar-senha)`)
  return { apply: argv.includes('--vai'), production: argv.includes('--producao'), changePassword: argv.includes('--trocar-senha') }
}

/** A conta do serviço tem de ser a `setes_sync` e nunca a administrativa; a senha não pode faltar. */
export function assertAccounts(a: { user?: string; password?: string; adminUser?: string }): void {
  if (!a.adminUser) throw new Error('Falta a conta administrativa (a que cria a conta do serviço)')
  if (a.user !== SERVICE_ACCOUNT) throw new Error(`A conta do serviço tem de ser '${SERVICE_ACCOUNT}' (recebido: '${a.user ?? ''}')`)
  if (a.user === a.adminUser) throw new Error('A conta do serviço não pode ser a administrativa')
  if (!a.password) throw new Error(`Falta a senha da conta '${SERVICE_ACCOUNT}' (o Valdo a põe no .env)`)
}

/**
 * Schema de cliente aceito: `setes_` + 1..58 de [a-z0-9_], nunca `setes_central`. Conferido pela LISTA de caracteres
 * (a mesma regra do validador de schema da auth-api, PADROES §11 regra 16).
 */
export function isValidTenantSchema(name: unknown): name is string {
  if (typeof name !== 'string' || name.length < 7 || name.length > 64) return false
  if (!name.startsWith('setes_') || name === 'setes_central') return false
  for (const ch of name) if (!'abcdefghijklmnopqrstuvwxyz0123456789_'.includes(ch)) return false
  return true
}

/** Em GRANT de banco o `_` é curinga: escreve o nome com `\_` (o `%` não passa no validador). */
export function escapeGrantDbName(name: string): string {
  if (!isValidTenantSchema(name)) throw new Error(`Schema de cliente recusado: ${JSON.stringify(name)}`)
  return name.replace(/_/g, '\\_')
}

/** As seções do `ops/grants.sql` (marcadas por `-- @@<nome>`), cada uma com os comandos sem comentário. */
export function parseGrantsFile(text: string): Record<GrantsSection, string[]> {
  const out: Record<GrantsSection, string[]> = { conta: [], central: [], 'somente-fora-de-producao': [], 'por-schema': [] }
  let current: GrantsSection | null = null
  let buf = ''
  for (const raw of text.split(/\r?\n/)) {
    const mark = /^--\s*@@([a-z-]+)\s*$/.exec(raw.trim())
    if (mark) {
      if (!(mark[1] in out)) throw new Error(`Seção desconhecida no grants.sql: ${mark[1]}`)
      current = mark[1] as GrantsSection
      continue
    }
    const line = raw.trim()
    if (!line || line.startsWith('--')) continue
    if (!current) throw new Error(`Comando fora de seção no grants.sql: ${line}`)
    buf += (buf ? ' ' : '') + line
    if (line.endsWith(';')) { out[current].push(buf.slice(0, -1).replace(/\s+/g, ' ').trim()); buf = '' }
  }
  if (buf) throw new Error('grants.sql termina sem ";"')
  return out
}

export function readGrantsFile(file = GRANTS_FILE): Record<GrantsSection, string[]> {
  return parseGrantsFile(fs.readFileSync(file, 'utf8'))
}

/**
 * O plano, na ordem: a conta (senha como parâmetro, `***` no que se mostra), o central, a seção de teste (fora de
 * produção) e um GRANT por schema. Com `changePassword`, um ALTER USER no fim da conta.
 */
export function buildPlan(
  sections: Record<GrantsSection, string[]>,
  opts: { schemas: string[]; production: boolean; password: string; changePassword?: boolean },
): Statement[] {
  const plan: Statement[] = []
  const withPassword = (sql: string): Statement => {
    if (!sql.includes(`'${PASSWORD_MARK}'`)) throw new Error(`Comando de conta sem o marcador da senha: ${sql}`)
    return { sql: sql.replace(`'${PASSWORD_MARK}'`, '?'), params: [opts.password], display: sql.replace(`'${PASSWORD_MARK}'`, "'***'") }
  }
  const plain = (sql: string): Statement => {
    if (sql.includes(PASSWORD_MARK) || sql.includes(SCHEMA_MARK)) throw new Error(`Marcador fora do lugar: ${sql}`)
    return { sql, params: [], display: sql }
  }
  for (const s of sections.conta) plan.push(withPassword(s))
  if (opts.changePassword) plan.push(withPassword(`ALTER USER '${SERVICE_ACCOUNT}'@'%' IDENTIFIED BY '${PASSWORD_MARK}'`))
  for (const s of sections.central) plan.push(plain(s))
  if (!opts.production) for (const s of sections['somente-fora-de-producao']) plan.push(plain(s))
  for (const schema of opts.schemas) {
    const db = escapeGrantDbName(schema)
    for (const s of sections['por-schema']) {
      if (!s.includes(SCHEMA_MARK)) throw new Error(`Comando por schema sem ${SCHEMA_MARK}: ${s}`)
      const sql = s.split(SCHEMA_MARK).join(db)
      plan.push({ sql, params: [], display: sql })
    }
  }
  return plan
}

/** Tira o segredo de um texto (mensagem de erro do motor) antes de mostrar. */
export function maskSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join('***') : text
}

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<any> }

/** Os schemas das instituições com chave de sync (ativa ou não: a chave inativa pode voltar), conferidos. */
export async function listSyncSchemas(conn: Queryable): Promise<{ schemas: string[]; skipped: { name: unknown; reason: string }[] }> {
  const [rows] = await conn.query(
    `SELECT DISTINCT i.schema_name AS name
       FROM setes_central.tb_institution i
       JOIN setes_central.tb_sync_api_key k ON k.tb_institution_id = i.id
      ORDER BY i.schema_name`)
  const [existing] = await conn.query(`SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA`)
  const exists = new Set((existing as { name: string }[]).map(r => r.name))
  const schemas: string[] = []
  const skipped: { name: unknown; reason: string }[] = []
  for (const { name } of rows as { name: unknown }[]) {
    if (!isValidTenantSchema(name)) skipped.push({ name, reason: 'nome fora do validador' })
    else if (!exists.has(name)) skipped.push({ name, reason: 'schema não existe' })
    else schemas.push(name)
  }
  return { schemas, skipped }
}
