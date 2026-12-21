import { Router, Request, Response } from 'express'
import { z } from 'zod'
import type { PoolConnection } from 'mysql2/promise'
import pool from '@shared/db/connection'
import { syncSuccess, syncError } from '../sync.response'
import { HttpError } from '@shared/errors/http-error'
import logger from '@shared/logger/logger'

const router = Router()

/**
 * Registro da reforma tributária (TRIB.E3.P1) — ID LOCAL: TB_TAXES.ID do
 * Firebird É o id na web (tb_taxes_ibscbs, PK id + tb_institution_id,
 * setes-api migration 090). Enviado ANTES da regra de tributação, que aponta
 * para ele pelo elo tb_tax_rule.tb_taxes_ibscbs_id (taxrule.ts).
 *
 * Num estabelecimento de origem D o registro é do ERP Desktop (SETES-SYNC#18):
 * o que chega grava por cima pelo par (id, instituição).
 *
 * Contrato: nomes do DTO da web (setes-api src/modules/taxes-ibscbs). O canal
 * é fiel à origem: a classificação só é conferida por EXISTÊNCIA no catálogo
 * central (SETES-SYNC#20; a vigência é do faturamento, na data do fato) e o
 * diferimento passa como está — zero ou nulo = sem linha (A-CLS7). O CST não
 * sobe: a web o deriva do prefixo do cClassTrib.
 *
 * Exclusão (SETES-SYNC#13): basta o id com deleted='S'. O registro e as
 * filhas são marcados excluídos e as regras da mesma instituição que apontam
 * para ele ficam sem registro.
 *
 * Erros: 400 corpo inválido (sem cClassTrib, forma errada, diferimento fora do
 * domínio, descrição longa); 422 classificação fora do catálogo central. Nada
 * é gravado.
 */

const TAXES = ['U', 'M', 'C'] as const

/** Char do Firebird: texto aparado; branco = ausente. */
const legacyText = (v: unknown) =>
  typeof v === 'string' ? (v.trim() === '' ? undefined : v.trim()) : v

/**
 * Percentual de diferimento como texto exato, sem ponto flutuante. Número
 * JSON passa por toFixed(10) sem os zeros à direita (o artefato
 * 3.3330000000000002 vira 3.333; 1e-7 vira 0.0000001 e é recusado). Devolve
 * null para o zero (sem linha) e undefined para o que está fora do domínio:
 * acima de 0 e até 100, com até 4 casas.
 */
export function deferralRateText(value: unknown): string | null | undefined {
  let text: string
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    text = value.toFixed(10)
  } else if (typeof value === 'string') {
    text = value.trim()
  } else {
    return undefined
  }
  const m = /^(\d{1,3})(?:\.(\d+))?$/.exec(text)
  if (!m) return undefined
  const intPart = Number(m[1])
  const frac = (m[2] ?? '').replace(/0+$/, '')
  if (frac.length > 4) return undefined
  if (intPart > 100 || (intPart === 100 && frac !== '')) return undefined
  if (intPart === 0 && frac === '') return null
  return frac ? `${intPart}.${frac}` : String(intPart)
}

const deferralItem = z.object({
  tax:  z.preprocess(legacyText, z.enum(TAXES)),
  rate: z.union([z.number(), z.string()]).nullable().refine(v => v === null || deferralRateText(v) !== undefined,
    { message: 'Percentual de diferimento acima de 0 e até 100, com até 4 casas (0 = sem diferimento)' }),
})

export const taxesIbscbsBody = z.object({
  id:                 z.number().int().positive(),
  description:        z.preprocess(legacyText, z.string().max(100, 'A descrição tem no máximo 100 caracteres').optional()),
  classificationCode: z.preprocess(legacyText, z.string().regex(/^[0-9]{6}$/, 'O cClassTrib deve ter 6 dígitos').optional()),
  deferrals:          z.array(deferralItem).max(3)
    .refine(arr => new Set(arr.map(d => d.tax)).size === arr.length, { message: 'No máximo um diferimento por tributo' })
    .nullish(),
  deleted:            z.preprocess(legacyText, z.enum(['S', 'N']).optional().default('N')),
}).superRefine((b, ctx) => {
  if (b.deleted === 'N' && !b.classificationCode) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['classificationCode'], message: 'Informe o cClassTrib do registro' })
  }
})

export type TaxesIbscbsBody = z.infer<typeof taxesIbscbsBody>

/** Classificação no catálogo central — só existência (SETES-SYNC#20). */
async function classificationExists(conn: PoolConnection, code: string): Promise<boolean> {
  const [rows] = await conn.query<any[]>(
    `SELECT code FROM setes_central.tb_tax_ibscbs_classification WHERE code = ? AND deleted = 'N' LIMIT 1`, [code])
  return rows.length > 0
}

/** Upsert do registro pelo par e troca inteira das filhas (molde savePieces do taxrule.ts). */
async function upsertTaxes(conn: PoolConnection, institutionId: number, b: TaxesIbscbsBody): Promise<string[]> {
  const code = b.classificationCode!
  await conn.query(
    `INSERT INTO tb_taxes_ibscbs
       (id, tb_institution_id, description, classification_code, created_at, updated_at, deleted)
     VALUES (?, ?, ?, ?, NOW(), NOW(), 'N')
     ON DUPLICATE KEY UPDATE
       description = VALUES(description), classification_code = VALUES(classification_code),
       deleted = 'N', updated_at = NOW()`,
    [b.id, institutionId, b.description ?? code, code])
  await conn.query(
    `UPDATE tb_taxes_ibscbs_deferral SET deleted = 'S', updated_at = NOW() WHERE id = ? AND tb_institution_id = ?`,
    [b.id, institutionId])
  const saved: string[] = []
  for (const d of b.deferrals ?? []) {
    const rate = d.rate === null ? null : deferralRateText(d.rate)
    if (rate === null || rate === undefined) continue
    await conn.query(
      `INSERT INTO tb_taxes_ibscbs_deferral (id, tb_institution_id, tax, rate, created_at, updated_at, deleted)
       VALUES (?, ?, ?, ?, NOW(), NOW(), 'N')
       ON DUPLICATE KEY UPDATE rate = VALUES(rate), deleted = 'N', updated_at = NOW()`,
      [b.id, institutionId, d.tax, rate])
    saved.push(d.tax)
  }
  return saved
}

/**
 * SETES-SYNC#13: trava o registro (primeiro o registro, depois as regras — a
 * mesma ordem do elo no taxrule.ts), marca o registro e as filhas e desliga
 * as regras da instituição que apontam para ele.
 */
async function softDeleteTaxes(
  conn: PoolConnection, institutionId: number, id: number
): Promise<{ existed: boolean; unlinkedRules: number }> {
  const [found] = await conn.query<any[]>(
    `SELECT id FROM tb_taxes_ibscbs WHERE id = ? AND tb_institution_id = ? FOR UPDATE`, [id, institutionId])
  if (!found.length) return { existed: false, unlinkedRules: 0 }
  await conn.query(
    `UPDATE tb_taxes_ibscbs SET deleted = 'S', updated_at = NOW() WHERE id = ? AND tb_institution_id = ?`,
    [id, institutionId])
  await conn.query(
    `UPDATE tb_taxes_ibscbs_deferral SET deleted = 'S', updated_at = NOW() WHERE id = ? AND tb_institution_id = ?`,
    [id, institutionId])
  const [result] = await conn.query<any>(
    `UPDATE tb_tax_rule SET tb_taxes_ibscbs_id = NULL, updated_at = NOW()
      WHERE tb_taxes_ibscbs_id = ? AND tb_institution_id = ?`,
    [id, institutionId])
  return { existed: true, unlinkedRules: Number(result?.affectedRows ?? 0) }
}

/**
 * @swagger
 * /taxes-ibscbs/sincronize:
 *   post:
 *     summary: Sincronizar Registro da reforma tributária (id local)
 *     description: >-
 *       Upsert em tb_taxes_ibscbs e tb_taxes_ibscbs_deferral do schema do
 *       cliente com id = TB_TAXES.ID do Firebird (chave id + institution).
 *       A classificação é conferida só por existência no catálogo central.
 *       Diferimento 0 ou nulo = sem linha. deleted='S' (basta o id) = soft
 *       delete do registro e das filhas, e as regras ligadas ficam sem registro.
 *     tags: [Sincronização]
 *     security: [{ ApiKeyAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [id]
 *             properties:
 *               id: { type: integer, example: 1 }
 *               description: { type: string, maxLength: 100, example: "Venda de mercadoria" }
 *               classificationCode: { type: string, example: "000001", description: "cClassTrib (6 dígitos); obrigatório se deleted='N'" }
 *               deferrals:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     tax: { type: string, enum: [U, M, C], description: "U = IBS da UF, M = IBS do município, C = CBS" }
 *                     rate: { type: number, example: 10.5, description: "Percentual de diferimento; 0 ou nulo = sem diferimento" }
 *               deleted: { type: string, enum: [S, N] }
 *     responses:
 *       200: { description: "{ ok, id }" }
 *       400: { description: Payload inválido }
 *       401: { description: X-Api-Key inválida ou ausente }
 *       422: { description: Classificação fora do catálogo central }
 *       500: { description: Erro ao processar }
 */
router.post('/taxes-ibscbs/sincronize', async (req: Request, res: Response) => {
  const conn = await pool.getConnection()
  try {
    const parsed = taxesIbscbsBody.safeParse(req.body)
    if (!parsed.success) {
      throw new HttpError(400, 'Payload inválido',
        parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })))
    }
    const body = parsed.data
    const { institutionId, schemaName } = req.syncClient!

    await conn.beginTransaction()
    await conn.query(`USE \`${schemaName}\``)

    if (body.deleted === 'S') {
      const { existed, unlinkedRules } = await softDeleteTaxes(conn, institutionId, body.id)
      await conn.commit()
      if (!existed) {
        logger.info(`Registro da reforma ${body.id}: exclusão de registro que não existe na web — nada a apagar`,
          { taxesIbscbsId: body.id })
      } else {
        logger.info(`Registro da reforma ${body.id}: excluído; ${unlinkedRules} regra(s) ficaram sem registro`,
          { taxesIbscbsId: body.id, unlinkedRules })
      }
      res.json(syncSuccess(body.id))
      return
    }

    if (!(await classificationExists(conn, body.classificationCode!))) {
      throw new HttpError(422, 'Classificação inválida para o registro da reforma', [{
        field: 'classificationCode',
        message: `cClassTrib '${body.classificationCode}' não existe no catálogo central`,
      }])
    }

    await upsertTaxes(conn, institutionId, body)
    await conn.commit()
    res.json(syncSuccess(body.id))
  } catch (err: any) {
    await conn.rollback()
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ ok: false, error: err.message, fields: err.fields, code: err.code })
      return
    }
    logger.error('Erro em /taxes-ibscbs/sincronize', { err, client: req.syncClient })
    res.status(500).json(syncError(err.message))
  } finally {
    conn.release()
  }
})

export default router
