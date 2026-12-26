import express from 'express'
import { orders } from './orders.js'
import { products } from './products.js'
import { webhook } from './webhook.js'

const app = express()
app.use(express.json())
app.use('/orders', orders)
app.use('/products', products)
app.use('/webhook', webhook)
app.listen(process.env.PORT ?? 3000)
