// Conecta Marsella — push notification to the admins when a neighbor asks to claim a business.
// Called by the signed-in neighbor right after request_business_claim. It only sends if that
// neighbor really has a fresh pending claim for the business. Secrets: same VAPID keys as send-push.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const asUser = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization') || '' } } });
    const { data: u } = await asUser.auth.getUser();
    if (!u?.user?.id) return json({ error: 'No autenticado' }, 401);
    const { business_id } = await req.json();
    if (!business_id) return json({ error: 'Datos inválidos' }, 400);

    // RLS lets the neighbor read only their own claims.
    const since = new Date(Date.now() - 3 * 60 * 1000).toISOString();
    const { data: mine } = await asUser.from('business_claims').select('id').eq('business_id', business_id).eq('status', 'pendiente').gte('created_at', since).limit(1);
    if (!mine?.length) return json({ sent: 0 });

    const pub = Deno.env.get('VAPID_PUBLIC_KEY'), priv = Deno.env.get('VAPID_PRIVATE_KEY');
    if (!pub || !priv) return json({ error: 'Faltan las llaves VAPID' }, 500);
    webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT') || 'mailto:info@hl-techhub.com', pub, priv);

    const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: biz } = await db.from('businesses').select('nombre').eq('id', business_id).maybeSingle();
    const { data: admins } = await db.from('admins').select('id');
    const ids = (admins || []).map((a) => a.id);
    const { data: subs } = ids.length ? await db.from('push_subscriptions').select('id,endpoint,p256dh,auth').in('profile_id', ids) : { data: [] };

    const payload = JSON.stringify({ title: 'Nueva solicitud de negocio', body: `Alguien quiere reclamar: ${String(biz?.nombre || 'un negocio').slice(0, 80)}`, url: 'https://marsella.hl-techhub.com/pages/admin.html', tag: 'claim' });
    let sent = 0; const dead: string[] = [];
    await Promise.all((subs || []).map(async (s) => {
      try { await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload); sent++; }
      catch (e) { if (e?.statusCode === 404 || e?.statusCode === 410) dead.push(s.id); }
    }));
    if (dead.length) await db.from('push_subscriptions').delete().in('id', dead);
    return json({ sent });
  } catch (e) {
    return json({ error: String(e?.message || e) }, 500);
  }
});
