import { createClient } from '@supabase/supabase-js'
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY)

export async function requireUser(req, res, next) {
  const token = req.headers.authorization?.replace('Bearer ', '')
  const { data } = await supabase.auth.getUser(token)
  if (!data.user) return res.status(401).end()
  req.user = data.user
  next()
}
