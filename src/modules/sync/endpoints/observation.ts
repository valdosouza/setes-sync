import { Router, Request, Response } from 'express'
import { z } from 'zod'
import pool from '@shared/db/connection'
import { syncSuccess, syncError } from '../sync.response'
import { HttpError } from '@shared/errors/http-error'
import logger from '@shared/logger/logger'

const router = Router()

/**
 * Observação fiscal — ID LOCAL: TB_OBSERVACAO.OBS_CODIGO do Firebird É o id na
 * web (tb_observation, PK id + tb_institution_id). Upsert simples pela PK.
 * Enviada ANTES da regra de tributação (a regra aponta para ela).
 * description (100) = descrição curta; note = texto da observação (blob, sem
 * limite além do corpo da requisição); general = OBS_GERAL (char 1, vindo
 * como está na origem). deleted='S' = soft delete (D2): a linha fica.
 */
export const observationBody = z.object({
  id:          z.number().int().positive(),
  description: z.string().max(100).optional().nullable(),
  note:        z.string().optional().nullable(),
  general:     z.string().trim().max(1).optional().nullable(),
  deleted:     z.enum(['S', 'N']).optional().default('N'),
})

/**
 * @swagger
 * /observation/sincronize:
 *   post:
 *     summary: Sincronizar Observação fiscal (id local)
 *     description: >-
 *       Upsert em tb_observation do schema do cliente com id = OBS_CODIGO do
 *       Firebird (PK id + institution). deleted='S' = soft delete.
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
 *               description: { type: string, maxLength: 100, example: Observação geral }
 *               note: { type: string, example: Texto da observação }
 *               general: { type: string, maxLength: 1, example: "1" }
 *               deleted: { type: string, enum: [S, N] }
 *     responses:
 *       200: { description: "{ ok, id }" }
 *       400: { description: Payload inválido }
 *       401: { description: X-Api-Key inválida ou ausente }
 *       500: { description: Erro ao processar }
 */
router.post('/observation/sincronize', async (req: Request, res: Response) => {
  const conn = await pool.getConnection()
  try {
    const parsed = observationBody.safeParse(req.body)
    if (!parsed.success) {
      throw new HttpError(400, 'Payload inválido',
        parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })))
    }
    const { id, description, note, general, deleted } = parsed.data
    const { institutionId, schemaName } = req.syncClient!

    await conn.beginTransaction()
    await conn.query(`USE \`${schemaName}\``)

    await conn.query(
      `INSERT INTO tb_observation
         (id, tb_institution_id, description, note, general, deleted, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         description = VALUES(description), note = VALUES(note),
         general = VALUES(general), deleted = VALUES(deleted), updated_at = NOW()`,
      [id, institutionId, description ?? null, note ?? null, general ?? null, deleted]
    )

    await conn.commit()
    res.json(syncSuccess(id))
  } catch (err: any) {
    await conn.rollback()
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ ok: false, error: err.message, fields: err.fields, code: err.code })
      return
    }
    logger.error('Erro em /observation/sincronize', { err, client: req.syncClient })
    res.status(500).json(syncError(err.message))
  } finally {
    conn.release()
  }
})

export default router
