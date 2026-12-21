import { Router, Request, Response } from 'express'
import { z } from 'zod'
import type { PoolConnection } from 'mysql2/promise'
import pool from '@shared/db/connection'
import { syncSuccess, syncError } from '../sync.response'
import { HttpError, FieldError } from '@shared/errors/http-error'
import logger from '@shared/logger/logger'
import { applyTaxRuleDefaults, PisCofinsPiece, RegimeGroup } from '../tax-rule-defaults'
import { fetchEmitterRegime } from '../emitter-regime'

const router = Router()

/**
 * Regra de tributação (TRIB.E2.P2) — ID LOCAL: TB_TRIBUTACAO.TRB_CODIGO do
 * Firebird É o id na web. Chave (id, tb_institution_id) na regra e nas 6
 * peças (setes-api:GRUPO.E7, migration 086): matriz e filial no mesmo schema
 * não se sobrescrevem. Sem a 086 aplicada o primeiro comando de peça falha
 * (coluna desconhecida) e a transação volta inteira.
 *
 * Contrato: desenho do endpoint §3 (nomes do DTO da web, tax-rules.dto.ts).
 * O canal é fiel à origem: o Sincronizador manda o que o Firebird tem, sem
 * decisão fiscal. Aqui só se completa o que a web exige e a origem não tem,
 * pelo módulo isolado tax-rule-defaults.ts (o único lugar com CST padrão).
 *
 * Peças: cópia consciente do savePieces do setes-api (shared/tax-rule/
 * pieces.ts), sem importar módulo dele — apaga tudo (soft) e regrava o que
 * veio; PRESENÇA = incidência; peça ausente = peça apagada. A peça de IBS/CBS
 * (tb_tax_rule_ibscbs) fica fora do contrato: nem o upsert nem a exclusão a
 * tocam (o setes-api:IBS.E10.P5 a remove; TRIB.E3.P1, A-TRIB7).
 *
 * Elo com o registro da reforma (TRIB.E3.P1, SETES-SYNC#18/#19):
 * selector.taxesIbscbsId. Ausente = não mexe no elo gravado (o executável
 * antigo não manda; a coluna nem entra no SQL). Nulo ou 0 = sem registro. Id
 * = liga se o registro estiver vivo na mesma instituição (lido com LOCK IN
 * SHARE MODE); excluído, inexistente ou de outra instituição = grava sem
 * registro e avisa no log — nunca 409.
 *
 * Erros: 409 PRODUCT_NOT_SYNCED / OBSERVATION_NOT_SYNCED / CFOP_NOT_FOUND /
 * STATE_NOT_FOUND (dependência ainda não chegou); 422 para código fora do
 * catálogo central (CST, CSOSN, modBC, desoneração), CFOP de sentido
 * contrário ou sem sentido, e ICMS-ST sem ICMS; 400 para corpo inválido e
 * para regra sem nenhuma peça. IPI sem CST (com ou sem alíquota) não é erro:
 * a regra grava sem a peça IPI e o logger registra (decisão do Valdo,
 * 2026-11-28, "opção 1" — tb_tax_rule_ipi exige o CST).
 */

const ORIGINS  = ['0', '1', '2', '3', '4', '5', '6', '7', '8'] as const
const PURPOSES = ['0', '1', '2', '3', '4', '5', '6', '7'] as const

/** Char do Firebird: texto trimado (CHAR vem com espaço à direita); número vira
 *  texto; branco = ausente. Nenhum valor é inventado. */
const legacy = (v: unknown) =>
  typeof v === 'number' ? String(v)
    : typeof v === 'string' ? (v.trim() === '' ? undefined : v.trim())
    : v

/** Id de referência: 0 ou nulo = curinga (NULL na web). */
const wildcardId = z.preprocess(v => (v === 0 ? null : v), z.number().int().positive().nullish())
const flagSN     = z.preprocess(legacy, z.enum(['S', 'N']))
const flagSNOptN = z.preprocess(legacy, z.enum(['S', 'N']).optional().default('N'))
const aliq       = z.number().min(0).max(100).nullish()

export const taxRuleBody = z.object({
  id: z.number().int().positive(),
  selector: z.object({
    productId:     wildcardId,
    ncm:           z.preprocess(legacy, z.string().regex(/^[0-9]{8}$/, 'O NCM deve ter 8 dígitos').nullish()),
    origin:        z.preprocess(legacy, z.enum(ORIGINS)),
    finalConsumer: flagSN,
    simples:       flagSN,
    st:            flagSN,
    purpose:       z.preprocess(legacy, z.enum(PURPOSES)),
    direction:     z.preprocess(legacy, z.enum(['E', 'S'])),
    cfopId:        z.preprocess(legacy, z.string().max(10).nullish()),
    stateId:       wildcardId,
    observationId: wildcardId,
    taxesIbscbsId: wildcardId,
  }),
  icms: z.object({
    cstNr:         z.preprocess(legacy, z.string().length(2).nullish()),
    csosn:         z.preprocess(legacy, z.string().length(3).nullish()),
    modBc:         z.preprocess(legacy, z.string().max(2).nullish()),
    dischargeId:   wildcardId,
    aliq,
    aliqReduction: aliq,
    baseReduction: aliq,
    deferred:      flagSNOptN,
    deferredAliq:  aliq,
    highlight:     flagSNOptN,
  }).refine(v => v.cstNr || v.csosn,
    { message: 'Informe o CST (regime normal) e/ou o CSOSN (Simples)', path: ['cstNr'] }).nullish(),
  icmsSt: z.object({
    modBcSt:                z.preprocess(legacy, z.string().max(2).nullish()),
    propagateBaseReduction: flagSNOptN,
  }).nullish(),
  // cst opcional AQUI de propósito: IPI sem CST não é corpo inválido (ver acima).
  ipi: z.object({
    cst:  z.preprocess(legacy, z.string().length(2).nullish()),
    aliq,
  }).nullish(),
  pisCofins: z.array(z.object({
    kind: z.preprocess(legacy, z.enum(['P', 'C'])),
    cst:  z.preprocess(legacy, z.string().length(2)),
    aliq,
  })).max(2).refine(arr => new Set(arr.map(p => p.kind)).size === arr.length,
    { message: 'No máximo uma peça por kind (P/C)' }).nullish(),
  ii: z.object({
    iiAliq: aliq, irpjAliq: aliq, csllAliq: aliq, afrmmAliq: aliq, siscomexAliq: aliq,
  }).nullish(),
  deleted: z.preprocess(legacy, z.enum(['S', 'N']).optional().default('N')),
})

export type TaxRuleBody = z.infer<typeof taxRuleBody>
type Selector = TaxRuleBody['selector']

export type TaxRulePieces = {
  icms?:      NonNullable<TaxRuleBody['icms']> | null
  icmsSt?:    NonNullable<TaxRuleBody['icmsSt']> | null
  ipi?:       { cst: string; aliq?: number | null } | null
  pisCofins?: PisCofinsPiece[] | null
  ii?:        NonNullable<TaxRuleBody['ii']> | null
}

const PIECE_TABLES = ['tb_tax_rule_icms', 'tb_tax_rule_icms_st', 'tb_tax_rule_ipi',
                      'tb_tax_rule_pis_cofins', 'tb_tax_rule_ii'] as const

const conflict = (message: string, field: string, code: string) =>
  new HttpError(409, message, [{ field, message: 'sincronize antes — reenviar depois' }], code)

/** Peças recebidas. IPI sem CST (com ou sem alíquota) sai e volta em `ignoredIpi`, para o logger. */
export function piecesFromBody(b: TaxRuleBody): { pieces: TaxRulePieces; ignoredIpi: { aliq: number | null } | null } {
  const ipiOk = !!b.ipi?.cst
  return {
    pieces: {
      icms: b.icms ?? null,
      icmsSt: b.icmsSt ?? null,
      ipi: ipiOk ? { cst: b.ipi!.cst!, aliq: b.ipi!.aliq ?? null } : null,
      pisCofins: (b.pisCofins ?? []).map(p => ({ kind: p.kind, cst: p.cst, aliq: p.aliq ?? null })),
      ii: b.ii ?? null,
    },
    ignoredIpi: b.ipi && !ipiOk ? { aliq: b.ipi.aliq ?? null } : null,
  }
}

/** Ao menos uma peça (o DTO da web: icms, ipi, pisCofins ou ii; icmsSt sozinho não define tributo). */
export function hasAnyPiece(p: TaxRulePieces): boolean {
  return !!(p.icms || p.ipi || (p.pisCofins?.length ?? 0) > 0 || p.ii)
}

/** CFOP e UF no catálogo central: inexistente = 409 (dependência). O sentido do CFOP é conferido em findInvalidCodes. */
async function assertCentralRefs(conn: PoolConnection, sel: Selector): Promise<{ way: string | null } | null> {
  let cfop: { way: string | null } | null = null
  if (sel.cfopId) {
    const [rows] = await conn.query<any[]>(
      `SELECT id, way FROM setes_central.tb_cfop WHERE id = ? AND deleted = 'N' LIMIT 1`, [sel.cfopId])
    if (!rows.length) throw conflict(`CFOP ${sel.cfopId} não existe no catálogo central`, 'selector.cfopId', 'CFOP_NOT_FOUND')
    cfop = { way: rows[0].way ?? null }
  }
  if (sel.stateId) {
    const [rows] = await conn.query<any[]>(
      `SELECT id FROM setes_central.tb_state WHERE id = ? AND deleted = 'N' LIMIT 1`, [sel.stateId])
    if (!rows.length) throw conflict(`UF ${sel.stateId} não existe no catálogo central`, 'selector.stateId', 'STATE_NOT_FOUND')
  }
  return cfop
}

/** Produto e observação do estabelecimento (id local, pelo par id + instituição). Pressupõe USE no schema. */
async function assertLocalRefs(conn: PoolConnection, institutionId: number, sel: Selector): Promise<void> {
  if (sel.productId) {
    const [rows] = await conn.query<any[]>(
      `SELECT id FROM tb_product WHERE id = ? AND tb_institution_id = ? LIMIT 1`, [sel.productId, institutionId])
    if (!rows.length) throw conflict(`Produto ${sel.productId} ainda não sincronizado`, 'selector.productId', 'PRODUCT_NOT_SYNCED')
  }
  if (sel.observationId) {
    const [rows] = await conn.query<any[]>(
      `SELECT id FROM tb_observation WHERE id = ? AND tb_institution_id = ? LIMIT 1`, [sel.observationId, institutionId])
    if (!rows.length) {
      throw conflict(`Observação ${sel.observationId} ainda não sincronizada`, 'selector.observationId', 'OBSERVATION_NOT_SYNCED')
    }
  }
}

/**
 * Códigos contra os catálogos centrais (cópia consciente do
 * findInvalidCatalogCodes do setes-api, pieces.ts): sem FK física nas colunas
 * string, a integridade é daqui. A desoneração (FK física INT) também é
 * conferida para responder 422 em vez de 500. Lista vazia = ok.
 */
export async function findInvalidCodes(
  conn: PoolConnection, p: TaxRulePieces, sel: Selector, cfop: { way: string | null } | null
): Promise<FieldError[]> {
  const invalid: FieldError[] = []
  const check = async (table: string, code: string | number | null | undefined, field: string) => {
    if (code === null || code === undefined || code === '') return
    const [rows] = await conn.query<any[]>(
      `SELECT id FROM setes_central.\`${table}\` WHERE id = ? AND deleted = 'N' LIMIT 1`, [code])
    if (!rows.length) invalid.push({ field, message: `Código '${code}' não existe em ${table}` })
  }
  if (cfop) {
    if (cfop.way !== 'E' && cfop.way !== 'S') {
      invalid.push({ field: 'selector.cfopId', message: `CFOP '${sel.cfopId}' sem sentido (way) no catálogo` })
    } else if (cfop.way !== sel.direction) {
      invalid.push({ field: 'selector.cfopId', message:
        `CFOP '${sel.cfopId}' é de ${cfop.way === 'E' ? 'entrada' : 'saída'} — contradiz o sentido da regra` })
    }
  }
  if (p.icms) {
    await check('tb_tax_icms_nr', p.icms.cstNr, 'icms.cstNr')
    await check('tb_tax_icms_sn', p.icms.csosn, 'icms.csosn')
    await check('tb_deter_base_tax_icms', p.icms.modBc, 'icms.modBc')
    await check('tb_discharge_icms', p.icms.dischargeId, 'icms.dischargeId')
  }
  if (p.icmsSt) await check('tb_deter_base_tax_icms_st', p.icmsSt.modBcSt, 'icmsSt.modBcSt')
  if (p.ipi) await check('tb_tax_ipi', p.ipi.cst, 'ipi.cst')
  for (const pc of p.pisCofins ?? []) {
    await check(pc.kind === 'P' ? 'tb_tax_pis' : 'tb_tax_cofins', pc.cst, `pisCofins.${pc.kind}.cst`)
  }
  return invalid
}

/** O elo a gravar: undefined = a chave não veio (não mexe); null = sem registro; número = registro vivo. */
type TaxesLink = { value: number | null | undefined; dropped?: { id: number; reason: 'deleted' | 'missing' } }

/**
 * Lê o registro da reforma com trava compartilhada (PADROES_BANCO §9 regra
 * 14): a exclusão do registro (FOR UPDATE) espera esta transação, e vice-versa.
 * Excluído (#13) ou inexistente/de outra instituição (#19) = sem registro.
 */
async function resolveTaxesLink(conn: PoolConnection, institutionId: number, sel: Selector): Promise<TaxesLink> {
  const ref = sel.taxesIbscbsId
  if (ref === undefined || ref === null) return { value: ref }
  const [rows] = await conn.query<any[]>(
    `SELECT deleted FROM tb_taxes_ibscbs WHERE id = ? AND tb_institution_id = ? LOCK IN SHARE MODE`, [ref, institutionId])
  if (!rows.length) return { value: null, dropped: { id: ref, reason: 'missing' } }
  if (rows[0].deleted === 'S') return { value: null, dropped: { id: ref, reason: 'deleted' } }
  return { value: ref }
}

/** Upsert do seletor pela PK (id, tb_institution_id). entity fica fora do contrato; o elo só entra quando a chave vem. */
async function upsertRule(
  conn: PoolConnection, institutionId: number, id: number, sel: Selector, link: TaxesLink
): Promise<void> {
  const withLink = link.value !== undefined
  await conn.query(
    `INSERT INTO tb_tax_rule
       (id, tb_institution_id, tb_product_id, ncm, origin, final_consumer, simples, st,
        purpose, direction, tb_cfop_id, tb_state_id, tb_observation_id${withLink ? ', tb_taxes_ibscbs_id' : ''},
        created_at, updated_at, deleted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${withLink ? ', ?' : ''}, NOW(), NOW(), 'N')
     ON DUPLICATE KEY UPDATE
       tb_product_id = VALUES(tb_product_id), ncm = VALUES(ncm), origin = VALUES(origin),
       final_consumer = VALUES(final_consumer), simples = VALUES(simples), st = VALUES(st),
       purpose = VALUES(purpose), direction = VALUES(direction), tb_cfop_id = VALUES(tb_cfop_id),
       tb_state_id = VALUES(tb_state_id), tb_observation_id = VALUES(tb_observation_id),${
         withLink ? '\n       tb_taxes_ibscbs_id = VALUES(tb_taxes_ibscbs_id),' : ''}
       deleted = 'N', updated_at = NOW()`,
    [id, institutionId, sel.productId ?? null, sel.ncm ?? null, sel.origin, sel.finalConsumer,
     sel.simples, sel.st, sel.purpose, sel.direction, sel.cfopId ?? null, sel.stateId ?? null,
     sel.observationId ?? null, ...(withLink ? [link.value] : [])])
}

/** Cópia consciente do savePieces do setes-api, com a instituição na chave das peças (GRUPO.E7). */
export async function savePieces(
  conn: PoolConnection, institutionId: number, id: number, p: TaxRulePieces
): Promise<void> {
  for (const t of PIECE_TABLES) {
    await conn.query(
      `UPDATE ${t} SET deleted = 'S', updated_at = NOW() WHERE id = ? AND tb_institution_id = ?`,
      [id, institutionId])
  }
  if (p.icms) {
    await conn.query(
      `INSERT INTO tb_tax_rule_icms
         (id, tb_institution_id, tb_tax_icms_nr_id, tb_tax_icms_sn_id, tb_deter_base_tax_icms_id,
          tb_discharge_icms_id, aliq, aliq_reduction, base_reduction,
          deferred, deferred_aliq, highlight, created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 'N')
       ON DUPLICATE KEY UPDATE
         tb_tax_icms_nr_id = VALUES(tb_tax_icms_nr_id), tb_tax_icms_sn_id = VALUES(tb_tax_icms_sn_id),
         tb_deter_base_tax_icms_id = VALUES(tb_deter_base_tax_icms_id),
         tb_discharge_icms_id = VALUES(tb_discharge_icms_id),
         aliq = VALUES(aliq), aliq_reduction = VALUES(aliq_reduction),
         base_reduction = VALUES(base_reduction), deferred = VALUES(deferred),
         deferred_aliq = VALUES(deferred_aliq), highlight = VALUES(highlight),
         deleted = 'N', updated_at = NOW()`,
      [id, institutionId, p.icms.cstNr ?? null, p.icms.csosn ?? null, p.icms.modBc ?? null,
       p.icms.dischargeId ?? null, p.icms.aliq ?? null, p.icms.aliqReduction ?? null,
       p.icms.baseReduction ?? null, p.icms.deferred ?? 'N', p.icms.deferredAliq ?? null,
       p.icms.highlight ?? 'N'])
  }
  if (p.icmsSt) {
    await conn.query(
      `INSERT INTO tb_tax_rule_icms_st
         (id, tb_institution_id, tb_deter_base_tax_icms_st_id, propagate_base_reduction,
          created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, NOW(), NOW(), 'N')
       ON DUPLICATE KEY UPDATE
         tb_deter_base_tax_icms_st_id = VALUES(tb_deter_base_tax_icms_st_id),
         propagate_base_reduction = VALUES(propagate_base_reduction),
         deleted = 'N', updated_at = NOW()`,
      [id, institutionId, p.icmsSt.modBcSt ?? null, p.icmsSt.propagateBaseReduction ?? 'N'])
  }
  if (p.ipi) {
    await conn.query(
      `INSERT INTO tb_tax_rule_ipi (id, tb_institution_id, tb_tax_ipi_id, aliq, created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, NOW(), NOW(), 'N')
       ON DUPLICATE KEY UPDATE
         tb_tax_ipi_id = VALUES(tb_tax_ipi_id), aliq = VALUES(aliq), deleted = 'N', updated_at = NOW()`,
      [id, institutionId, p.ipi.cst, p.ipi.aliq ?? null])
  }
  for (const pc of p.pisCofins ?? []) {
    await conn.query(
      `INSERT INTO tb_tax_rule_pis_cofins (id, tb_institution_id, kind, cst, aliq, created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, ?, NOW(), NOW(), 'N')
       ON DUPLICATE KEY UPDATE cst = VALUES(cst), aliq = VALUES(aliq), deleted = 'N', updated_at = NOW()`,
      [id, institutionId, pc.kind, pc.cst, pc.aliq ?? null])
  }
  if (p.ii) {
    await conn.query(
      `INSERT INTO tb_tax_rule_ii
         (id, tb_institution_id, ii_aliq, irpj_aliq, csll_aliq, afrmm_aliq, siscomex_aliq,
          created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), 'N')
       ON DUPLICATE KEY UPDATE
         ii_aliq = VALUES(ii_aliq), irpj_aliq = VALUES(irpj_aliq), csll_aliq = VALUES(csll_aliq),
         afrmm_aliq = VALUES(afrmm_aliq), siscomex_aliq = VALUES(siscomex_aliq),
         deleted = 'N', updated_at = NOW()`,
      [id, institutionId, p.ii.iiAliq ?? null, p.ii.irpjAliq ?? null, p.ii.csllAliq ?? null,
       p.ii.afrmmAliq ?? null, p.ii.siscomexAliq ?? null])
  }
}

/**
 * Exclusão (deleted='S'): soft delete da regra e das 5 peças do contrato pelo
 * par, como o deleteTaxRuleCascade do setes-api; a peça tb_tax_rule_ibscbs não
 * é tocada (A-TRIB7). Não confere referência nem exige peça: a
 * exclusão nunca fica presa num 409 (o 409 não volta sozinho para a fila do
 * Sincronizador). Regra que não existe = nada a apagar, 200.
 */
async function softDeleteRule(conn: PoolConnection, institutionId: number, id: number): Promise<boolean> {
  const [result] = await conn.query<any>(
    `UPDATE tb_tax_rule SET deleted = 'S', updated_at = NOW() WHERE id = ? AND tb_institution_id = ?`,
    [id, institutionId])
  for (const t of PIECE_TABLES) {
    await conn.query(
      `UPDATE ${t} SET deleted = 'S', updated_at = NOW() WHERE id = ? AND tb_institution_id = ?`,
      [id, institutionId])
  }
  return Number(result?.affectedRows ?? 0) > 0
}

/** Depois do commit: o que o padrão completou, o IPI ignorado, o elo descartado e o PIS/COFINS que falta (pendência de faturamento). */
function logAfterSave(
  id: number, regime: RegimeGroup, p: TaxRulePieces, applied: string[], ignoredIpi: { aliq: number | null } | null,
  link: TaxesLink
): void {
  if (link.dropped) {
    const why = link.dropped.reason === 'deleted' ? 'excluído na web' : 'não está na web'
    logger.warn(`Regra ${id}: registro da reforma ${link.dropped.id} ${why} — gravada sem registro`,
      { taxRuleId: id, taxesIbscbsId: link.dropped.id, reason: link.dropped.reason })
  }
  if (ignoredIpi) {
    logger.warn(`Regra ${id}: IPI sem CST — gravada sem a peça IPI`,
      { taxRuleId: id, ignoredIpiAliq: ignoredIpi.aliq })
  }
  if (applied.length) {
    logger.info(`Regra ${id}: padrão de preenchimento completou ${applied.join(', ')}`,
      { taxRuleId: id, regime, defaultsApplied: applied })
  }
  const missing = (['P', 'C'] as const).filter(k => !(p.pisCofins ?? []).some(pc => pc.kind === k))
  if (missing.length) {
    logger.warn(`Regra ${id}: sem PIS/COFINS ${missing.join(', ')} (regime ${regime ?? 'desconhecido'}) — pendente de faturamento`,
      { taxRuleId: id, regime, missingKinds: missing })
  }
}

/**
 * @swagger
 * /tax-rule/sincronize:
 *   post:
 *     summary: Sincronizar Regra de tributação (id local)
 *     description: >-
 *       Upsert em tb_tax_rule e nas peças do schema do cliente com id =
 *       TRB_CODIGO do Firebird (chave id + institution). Peça ausente = peça
 *       apagada. No Simples, PIS/COFINS ausentes são completados com CST 07
 *       (RF-NFE-95). IPI sem CST grava sem a peça. selector.taxesIbscbsId:
 *       ausente = não mexe no elo; nulo ou 0 = sem registro; registro
 *       excluído ou ausente na web = sem registro, com aviso. deleted='S' =
 *       soft delete da regra e das peças.
 *     tags: [Sincronização]
 *     security: [{ ApiKeyAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [id, selector]
 *             properties:
 *               id: { type: integer, example: 6042 }
 *               selector:
 *                 type: object
 *                 required: [origin, finalConsumer, simples, st, purpose, direction]
 *                 properties:
 *                   productId: { type: integer, nullable: true, description: "0 ou nulo = qualquer produto" }
 *                   ncm: { type: string, nullable: true, example: "22021000" }
 *                   origin: { type: string, enum: ["0","1","2","3","4","5","6","7","8"] }
 *                   finalConsumer: { type: string, enum: [S, N] }
 *                   simples: { type: string, enum: [S, N] }
 *                   st: { type: string, enum: [S, N] }
 *                   purpose: { type: string, enum: ["0","1","2","3","4","5","6","7"] }
 *                   direction: { type: string, enum: [E, S] }
 *                   cfopId: { type: string, example: "5102" }
 *                   stateId: { type: integer, nullable: true, description: "IBGE; 0 ou nulo = curinga" }
 *                   observationId: { type: integer, nullable: true }
 *                   taxesIbscbsId: { type: integer, nullable: true, description: "Registro da reforma (TB_TAXES.ID); ausente = não mexe; 0 ou nulo = sem registro" }
 *               icms: { type: object, description: "cstNr, csosn, modBc, dischargeId, aliq, aliqReduction, baseReduction, deferred, deferredAliq, highlight" }
 *               icmsSt: { type: object, description: "modBcSt, propagateBaseReduction" }
 *               ipi: { type: object, description: "cst, aliq (sem cst = sem a peça)" }
 *               pisCofins: { type: array, items: { type: object, description: "kind P|C, cst, aliq" } }
 *               ii: { type: object, description: "iiAliq, irpjAliq, csllAliq, afrmmAliq, siscomexAliq" }
 *               deleted: { type: string, enum: [S, N] }
 *     responses:
 *       200: { description: "{ ok, id }" }
 *       400: { description: Payload inválido ou regra sem nenhuma peça }
 *       401: { description: X-Api-Key inválida ou ausente }
 *       409: { description: "PRODUCT_NOT_SYNCED, OBSERVATION_NOT_SYNCED, CFOP_NOT_FOUND ou STATE_NOT_FOUND — reenviar depois" }
 *       422: { description: "Código fora do catálogo central, CFOP de sentido contrário ou ICMS-ST sem ICMS" }
 *       500: { description: Erro ao processar }
 */
router.post('/tax-rule/sincronize', async (req: Request, res: Response) => {
  const conn = await pool.getConnection()
  try {
    const parsed = taxRuleBody.safeParse(req.body)
    if (!parsed.success) {
      throw new HttpError(400, 'Payload inválido',
        parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })))
    }
    const body = parsed.data
    const { id, selector } = body
    const { institutionId, schemaName } = req.syncClient!

    await conn.beginTransaction()
    await conn.query(`USE \`${schemaName}\``)

    if (body.deleted === 'S') {
      const existed = await softDeleteRule(conn, institutionId, id)
      if (!existed) logger.info(`Regra ${id}: exclusão de regra que não existe na web — nada a apagar`, { taxRuleId: id })
      await conn.commit()
      res.json(syncSuccess(id))
      return
    }

    const { pieces: received, ignoredIpi } = piecesFromBody(body)
    if (!hasAnyPiece(received)) {
      throw new HttpError(400, 'A regra precisa definir pelo menos um tributo (presença = incidência)',
        [{ field: 'selector', message: 'regra sem nenhuma peça' }], 'TAX_RULE_WITHOUT_PIECE')
    }
    if (received.icmsSt && !received.icms) {
      throw new HttpError(422, 'Peça ICMS-ST exige a peça ICMS',
        [{ field: 'icmsSt', message: 'Informe também o ICMS próprio' }])
    }

    const cfop = await assertCentralRefs(conn, selector)
    await assertLocalRefs(conn, institutionId, selector)
    const link = await resolveTaxesLink(conn, institutionId, selector)

    const regime = await fetchEmitterRegime(conn, institutionId)
    const { pieces, applied } = applyTaxRuleDefaults(regime, received)

    const invalid = await findInvalidCodes(conn, pieces, selector, cfop)
    if (invalid.length) throw new HttpError(422, 'Código inválido para a regra de tributação', invalid)

    await upsertRule(conn, institutionId, id, selector, link)
    await savePieces(conn, institutionId, id, pieces)
    await conn.commit()
    logAfterSave(id, regime, pieces, applied, ignoredIpi, link)
    res.json(syncSuccess(id))
  } catch (err: any) {
    await conn.rollback()
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ ok: false, error: err.message, fields: err.fields, code: err.code })
      return
    }
    logger.error('Erro em /tax-rule/sincronize', { err, client: req.syncClient })
    res.status(500).json(syncError(err.message))
  } finally {
    conn.release()
  }
})

export default router
