import { Router } from 'express'
import { pool } from './db.js'
import { verify } from './provider.js'

export const webhook = Router()

webhook.post('/', async (req, res) => {
  const event = verify(req)
  if (event.type === 'refund') {
    await pool.query(
      'insert into payments (order_id, provider_event, amount) values ($1, $2, $3)',
      [event.orderId, event.id, -event.amount]
    )
  }
  res.sendStatus(200)
})
