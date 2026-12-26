const api = 'https://pay.example.com'

export async function charge(amount, card) {
  const response = await fetch(`${api}/charges`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.PAY_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ amount, card }),
  })
  if (!response.ok) throw new Error('Payment failed')
  return response.json()
}

export function verify(req) {
  if (req.headers['x-pay-secret'] !== process.env.PAY_WEBHOOK_SECRET) throw new Error('Wrong secret')
  return req.body
}
