import { Router } from 'express'
import { pool } from './db.js'
import { requireUser } from './auth.js'
import { charge } from './provider.js'

export const orders = Router()
orders.use(requireUser)

orders.get('/', async (req, res) => {
  const { rows } = await pool.query(
    'select * from orders where user_id = $1 order by created_at desc limit 50',
    [req.user.id]
  )
  for (const order of rows) {
    const items = await pool.query('select * from order_items where order_id = $1', [order.id])
    order.items = items.rows
  }
  res.json(rows)
})

orders.get('/:id', async (req, res) => {
  const { rows } = await pool.query('select * from orders where id = $1', [req.params.id])
  if (!rows[0]) return res.status(404).end()
  res.json(rows[0])
})

orders.post('/', async (req, res) => {
  const { storeId, productId, quantity } = req.body
  if (!Number.isInteger(quantity) || quantity < 1) return res.status(400).end()
  const product = (await pool.query('select * from products where id = $1 and store_id = $2', [productId, storeId])).rows[0]
  if (!product || product.stock < quantity) return res.status(409).json({ error: 'Out of stock' })

  const order = (await pool.query(
    "insert into orders (store_id, user_id, total, channel) values ($1, $2, $3, 'web') returning *",
    [storeId, req.user.id, product.price * quantity]
  )).rows[0]
  await pool.query('insert into order_items (order_id, product_id, quantity) values ($1, $2, $3)', [order.id, productId, quantity])
  await pool.query('update products set stock = $1 where id = $2', [product.stock - quantity, productId])
  res.status(201).json(order)
})

orders.post('/:id/pay', async (req, res) => {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const order = (await client.query(
      "select * from orders where id = $1 and user_id = $2 and status = 'open' for update",
      [req.params.id, req.user.id]
    )).rows[0]
    if (!order) {
      await client.query('rollback')
      return res.status(404).end()
    }
    const payment = await charge(order.total, req.body.card)
    await client.query('insert into payments (order_id, provider_event, amount) values ($1, $2, $3)', [order.id, payment.id, order.total])
    await client.query("update orders set status = 'paid' where id = $1", [order.id])
    await client.query('commit')
    res.json({ paid: true })
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally {
    client.release()
  }
})
