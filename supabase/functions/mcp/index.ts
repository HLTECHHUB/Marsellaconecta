// Conecta Marsella — admin MCP server (Supabase Edge Function).
// Lets an admin (e.g. Daniela) work from her own AI app: review business claims, fix listings,
// read and answer service requests. Every call runs AS the signed-in user (OAuth 2.1 via Supabase Auth),
// so database security rules apply, and each tool also refuses anyone who is not in the admins table.
// No service-role key is used here.
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { pipeline } from 'npm:@supabase/middleware@1';
import { withOAuthProtectedResource, withSupabase } from 'npm:@supabase/server@1';
import { createMcpHandler, McpServer } from 'npm:@modelcontextprotocol/server@^2.0.0';
import { z } from 'npm:zod@^4.3.6';

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });
const fail = (msg: string) => ({ isError: true, content: [{ type: 'text' as const, text: msg }] });

Deno.serve(
  pipeline([withOAuthProtectedResource(), withSupabase({ auth: 'user' })], async (req: Request, { supabase }: any) => {
    // Admin gate: used by every tool.
    const guard = async () => {
      const { data } = await supabase.rpc('is_admin');
      return data === true;
    };
    const NOT_ADMIN = 'Solo las cuentas de administrador pueden usar esta herramienta.';

    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: 'conecta-marsella-admin', version: '1.0.0' });

      server.registerTool('whoami', { description: 'Shows which account is connected and whether it is an admin.', inputSchema: z.object({}) }, async () => {
        const { data: u } = await supabase.auth.getUser();
        return ok({ email: u?.user?.email ?? null, is_admin: await guard() });
      });

      server.registerTool('list_pending_claims', { description: 'Pending requests from neighbors who say a business is theirs.', inputSchema: z.object({}) }, async () => {
        if (!(await guard())) return fail(NOT_ADMIN);
        const { data: claims, error } = await supabase.from('business_claims').select('id,business_id,profile_id,note,created_at').eq('status', 'pendiente').order('created_at');
        if (error) return fail(error.message);
        const bids = [...new Set((claims || []).map((c: any) => c.business_id))], pids = [...new Set((claims || []).map((c: any) => c.profile_id))];
        const [{ data: biz }, { data: profs }] = await Promise.all([
          bids.length ? supabase.from('businesses').select('id,nombre,categoria').in('id', bids) : { data: [] },
          pids.length ? supabase.from('profiles').select('id,nombre,apellido,whatsapp,email').in('id', pids) : { data: [] },
        ]);
        return ok((claims || []).map((c: any) => ({ claim_id: c.id, created_at: c.created_at, message: c.note, business: (biz || []).find((b: any) => b.id === c.business_id), requester: (profs || []).find((p: any) => p.id === c.profile_id) })));
      });

      server.registerTool('resolve_claim', {
        description: 'Approve or reject a business claim. Approving makes the requester the owner of the business.',
        inputSchema: z.object({ claim_id: z.string().uuid(), approve: z.boolean() }),
      }, async ({ claim_id, approve }: any) => {
        if (!(await guard())) return fail(NOT_ADMIN);
        const { data, error } = await supabase.rpc('resolve_business_claim', { p_claim_id: claim_id, p_approve: approve });
        if (error) return fail(error.message);
        return ok({ done: data === true, note: data === true ? undefined : 'Not applied: the claim is no longer pending or the business already has an owner.' });
      });

      server.registerTool('list_businesses', {
        description: 'Lists businesses. Optional text search and a filter for businesses that have no owner yet.',
        inputSchema: z.object({ search: z.string().optional(), only_unowned: z.boolean().optional(), limit: z.number().int().min(1).max(100).optional() }),
      }, async ({ search, only_unowned, limit }: any) => {
        if (!(await guard())) return fail(NOT_ADMIN);
        let q = supabase.from('businesses').select('id,nombre,categoria,barrio,descripcion,horario,telefono,estado,owner_profile_id').order('nombre').limit(limit ?? 50);
        if (only_unowned) q = q.is('owner_profile_id', null);
        if (search) q = q.ilike('nombre', `%${String(search).replace(/[%,]/g, ' ')}%`);
        const { data, error } = await q;
        return error ? fail(error.message) : ok(data);
      });

      server.registerTool('update_business', {
        description: 'Fix text fields of a listing (spelling, description, hours, category, neighborhood). Does not change its status.',
        inputSchema: z.object({
          business_id: z.string().uuid(),
          nombre: z.string().max(120).optional(), descripcion: z.string().max(600).optional(), categoria: z.string().max(80).optional(),
          barrio: z.string().max(80).optional(), horario: z.string().max(120).optional(),
        }),
      }, async ({ business_id, ...fields }: any) => {
        if (!(await guard())) return fail(NOT_ADMIN);
        const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
        if (!Object.keys(patch).length) return fail('Nothing to change.');
        const { data, error } = await supabase.from('businesses').update(patch).eq('id', business_id).select('id,nombre,categoria,barrio,descripcion,horario').maybeSingle();
        return error ? fail(error.message) : data ? ok(data) : fail('Business not found.');
      });

      server.registerTool('list_service_requests', {
        description: 'Recent requests and orders sent to businesses (newest first), with the customer name and status.',
        inputSchema: z.object({ status: z.enum(['pendiente', 'aceptado', 'rechazado', 'completado', 'cancelado']).optional(), limit: z.number().int().min(1).max(50).optional() }),
      }, async ({ status, limit }: any) => {
        if (!(await guard())) return fail(NOT_ADMIN);
        let q = supabase.from('orders').select('id,business_id,customer_name,status,created_at,items,total').order('created_at', { ascending: false }).limit(limit ?? 20);
        if (status) q = q.eq('status', status);
        const { data: orders, error } = await q;
        if (error) return fail(error.message);
        const bids = [...new Set((orders || []).map((o: any) => o.business_id))];
        const { data: biz } = bids.length ? await supabase.from('businesses').select('id,nombre').in('id', bids) : { data: [] };
        return ok((orders || []).map((o: any) => ({ order_id: o.id, business: (biz || []).find((b: any) => b.id === o.business_id)?.nombre, customer: o.customer_name, status: o.status, created_at: o.created_at, is_service_request: !!(o.items || []).some((i: any) => i.service), total: o.total })));
      });

      server.registerTool('read_chat', {
        description: 'Reads the chat messages of one order or service request.',
        inputSchema: z.object({ order_id: z.string().uuid() }),
      }, async ({ order_id }: any) => {
        if (!(await guard())) return fail(NOT_ADMIN);
        const { data, error } = await supabase.from('order_messages').select('sender_role,body,created_at').eq('order_id', order_id).order('created_at');
        return error ? fail(error.message) : ok(data);
      });

      server.registerTool('reply_chat', {
        description: 'Sends a chat reply as the business. Phone numbers and links are blocked by the app rules.',
        inputSchema: z.object({ order_id: z.string().uuid(), text: z.string().min(1).max(500) }),
      }, async ({ order_id, text }: any) => {
        if (!(await guard())) return fail(NOT_ADMIN);
        const { error } = await supabase.rpc('send_order_message', { p_order_id: order_id, p_body: text });
        return error ? fail(error.message) : ok({ sent: true });
      });

      server.registerTool('respond_request', {
        description: 'Accept or reject a pending request or order.',
        inputSchema: z.object({ order_id: z.string().uuid(), accept: z.boolean() }),
      }, async ({ order_id, accept }: any) => {
        if (!(await guard())) return fail(NOT_ADMIN);
        const { error } = await supabase.rpc('respond_order', { p_order_id: order_id, p_status: accept ? 'aceptado' : 'rechazado' });
        return error ? fail(error.message) : ok({ done: true });
      });

      return server;
    });
    return handler.fetch(req);
  }),
);
