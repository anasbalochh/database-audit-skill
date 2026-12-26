import { Router } from 'express'
import { pool } from './db.js'

export const products = Router()
const COLUMNS = { name: 'name', newest: 'id' }

products.get('/', async (req, res) => {
  const column = COLUMNS[req.query.sort] ?? 'id'
  const { rows } = await pool.query(
    `select id, name, price from products where store_id = $1 order by ${column} limit 100`,
    [req.query.store]
  )
  res.json(rows)
})

products.get('/search', async (req, res) => {
  const { rows } = await pool.query(
    `select id, name, price from products where store_id = $1 and name ilike '%${req.query.q}%' limit 20`,
    [req.query.store]
  )
  res.json(rows)
})
