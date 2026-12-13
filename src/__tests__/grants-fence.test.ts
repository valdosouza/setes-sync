/**
 * ENT.E8.P1 (D-AU28; PADROES_BANCO §11 regra 5) — cerca: o GRANT documentado da conta `setes_sync`
 * (`ops/grants.sql`) cobre o SQL que o serviço roda no `setes_central`, e o serviço não ganha DELETE nem DDL.
 * Sem banco: lê os arquivos.
 *   (i)   toda tabela `setes_central.tb_*` citada no `src` está no GRANT;
 *   (ii)  as de nome DINÂMICO também (listas escritas aqui e conferidas contra o arquivo de origem);
 *   (iii) as tabelas do módulo de teste estão na seção "somente fora de produção";
 *   (iv)  nenhum DELETE/DROP/ALTER/TRUNCATE/REPLACE no `src`; CREATE só o `CREATE TABLE IF NOT EXISTS` do módulo de teste;
 *   (v)   nenhum arquivo do `src` lê a conta administrativa;
 *   (vi)  tabela do central em que o `src` escreve tem INSERT/UPDATE no GRANT.
 */
import fs from 'fs'
import path from 'path'
import { readGrantsFile } from '@shared/db/grants-plan'

const SRC = path.resolve(__dirname, '..')
function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => {
    const p = path.join(dir, d.name)
    if (d.isDirectory()) return d.name === '__tests__' || d.name === 'test-setup' ? [] : walk(p)
    return /\.ts$/.test(d.name) && !/\.test\.ts$/.test(d.name) ? [p] : []
  })
}
const files = walk(SRC).map(f => ({ rel: path.relative(SRC, f).replace(/\\/g, '/'), text: fs.readFileSync(f, 'utf8') }))
const rel = (f: string) => files.find(x => x.rel === f)!.text

// O GRANT do central, por tabela: privilégios (com ou sem lista de colunas).
const sections = readGrantsFile()
type Privs = Set<string>
function grantsByTable(stmts: string[]): Map<string, Privs> {
  const out = new Map<string, Privs>()
  for (const s of stmts) {
    const m = /^GRANT ([\s\S]+?) ON `setes_central`\.`(tb_[a-z0-9_]+)` TO 'setes_sync'@'%'$/.exec(s)
    if (!m) throw new Error(`GRANT do central fora da forma esperada: ${s}`)
    const privs = m[1].replace(/\([^)]*\)/g, '').split(',').map(p => p.trim().toUpperCase())
    const set = out.get(m[2]) ?? new Set<string>()
    privs.forEach(p => set.add(p))
    out.set(m[2], set)
  }
  return out
}
const central = grantsByTable(sections.central)
const testOnly = grantsByTable(sections['somente-fora-de-producao'])

// (ii) nomes dinâmicos — as listas e de onde vêm.
const DYNAMIC: { file: string; tables: string[] }[] = [
  { file: 'modules/sync/sync.catalog.ts', tables: ['tb_brand', 'tb_package', 'tb_measure', 'tb_payment_types'] },
  { file: 'shared/fiscal/fiscal.repository.ts', tables: ['tb_person', 'tb_company', 'tb_no_doc'] },
  { file: 'modules/sync/endpoints/taxrule.ts', tables: ['tb_tax_icms_nr', 'tb_tax_icms_sn', 'tb_deter_base_tax_icms',
    'tb_discharge_icms', 'tb_deter_base_tax_icms_st', 'tb_tax_ipi', 'tb_tax_pis', 'tb_tax_cofins'] },
]
const DYNAMIC_WRITES = ['tb_brand', 'tb_package', 'tb_measure', 'tb_payment_types', 'tb_person', 'tb_company', 'tb_no_doc']
const TEST_MODULE = 'modules/test/test-sync.service.ts'
// O planejador do aplicador (roda com a conta ADMINISTRATIVA, pelo `scripts/apply-grants.ts`): o serviço não o importa.
const PLANNER = 'shared/db/grants-plan.ts'
const TEST_TABLES = ['tb_sync_test_session', 'tb_sync_test_log']

describe('cerca do GRANT da conta setes_sync', () => {
  it('(i) toda tabela setes_central.tb_* citada no src está no GRANT', () => {
    const cited = new Set<string>()
    for (const f of files) for (const m of f.text.matchAll(/setes_central\.`?(tb_[a-z0-9_]+)/g)) cited.add(m[1])
    expect(cited.size).toBeGreaterThan(20)
    const missing = [...cited].filter(t => !central.has(t)).sort()
    expect(missing).toEqual([])
  })

  it('(ii) as tabelas de nome dinâmico estão no arquivo de origem e no GRANT', () => {
    for (const { file, tables } of DYNAMIC) {
      const text = rel(file)
      for (const t of tables) {
        expect([file, t, text.includes(`'${t}'`)]).toEqual([file, t, true])
        expect([t, central.has(t)]).toEqual([t, true])
      }
    }
    for (const t of DYNAMIC_WRITES) expect([t, central.get(t)?.has('INSERT') || central.get(t)?.has('UPDATE')]).toEqual([t, true])
  })

  it('(iii) as tabelas do módulo de teste estão só na seção "somente fora de produção"', () => {
    const text = rel(TEST_MODULE)
    for (const t of TEST_TABLES) {
      expect([t, text.includes(t)]).toEqual([t, true])
      expect([t, testOnly.has(t), central.has(t)]).toEqual([t, true, false])
    }
    expect(testOnly.get('tb_sync_test_session')!.has('CREATE')).toBe(true)
  })

  it('(iv) nenhum DELETE, DROP, ALTER, TRUNCATE ou REPLACE no src; CREATE só no módulo de teste', () => {
    const bad: string[] = []
    for (const f of files.filter(x => x.rel !== PLANNER)) {
      const sqlish = f.text.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')
      for (const m of sqlish.matchAll(/\b(DELETE\s+FROM|DROP\s+(TABLE|DATABASE|SCHEMA|VIEW|TRIGGER|PROCEDURE)|ALTER\s+(TABLE|DATABASE|USER)|TRUNCATE\s+(TABLE\s+)?\w|REPLACE\s+INTO|GRANT\s+\w+\s+ON|CREATE\s+(TABLE|DATABASE|SCHEMA|VIEW|TRIGGER|PROCEDURE|USER))/gi)) {
        const ok = f.rel === TEST_MODULE && /^CREATE\s+TABLE$/i.test(m[1].replace(/\s+/g, ' ').trim())
        if (!ok) bad.push(`${f.rel}: ${m[1]}`)
      }
    }
    expect(bad).toEqual([])
  })

  it('(v) nenhum arquivo do src lê a conta administrativa, e o serviço não importa o planejador', () => {
    expect(files.filter(f => f.text.includes('DB_ADMIN_')).map(f => f.rel)).toEqual([])
    expect(files.filter(f => f.rel !== PLANNER && /grants-plan/.test(f.text)).map(f => f.rel)).toEqual([])
  })

  it('(vi) tabela do central em que o src escreve tem INSERT/UPDATE no GRANT', () => {
    const lacking: string[] = []
    for (const f of files) {
      for (const m of f.text.matchAll(/\b(INSERT\s+INTO|UPDATE)\s+setes_central\.`?(tb_[a-z0-9_]+)`?/gi)) {
        const verb = /^INSERT/i.test(m[1]) ? 'INSERT' : 'UPDATE'
        const t = m[2]
        if (!central.get(t)?.has(verb)) lacking.push(`${f.rel}: ${verb} ${t}`)
        // ON DUPLICATE KEY pede também UPDATE
        if (verb === 'INSERT') {
          const end = f.text.indexOf('`', m.index! + m[0].length)
          const tail = f.text.slice(m.index!, end < 0 ? undefined : end)
          if (/ON DUPLICATE KEY UPDATE/i.test(tail) && !central.get(t)?.has('UPDATE')) lacking.push(`${f.rel}: ODKU ${t}`)
        }
      }
    }
    expect(lacking).toEqual([])
  })
})
