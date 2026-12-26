// AI support: status comes only from the get_order tool.
const { r, view } = require('./core');

async function facts(orderId) {
  const v = await view(orderId), o = await r.hgetall('o:' + orderId);
  const mins = t => t ? Math.round((Date.now() - t) / 60000) : 0;
  let delay = 'NONE';
  if (v.status === 'PLACED' && !v.paid && mins(o.at_PLACED) >= 5) delay = 'PAYMENT_PENDING';
  else if (v.status === 'PLACED' && v.paid && mins(o.at_PLACED) >= 5) delay = 'RESTAURANT_NOT_ACCEPTING';
  else if (v.status === 'ACCEPTED' && mins(o.at_ACCEPTED) >= 20) delay = 'SLOW_PREPARATION';
  else if (v.status === 'READY' && !v.rider && mins(o.at_READY) >= 3) delay = 'NO_RIDER_AVAILABLE';
  else if (v.status === 'READY' && v.rider && mins(o.at_READY) >= 10) delay = 'RIDER_SLOW_TO_PICKUP';
  else if (v.status === 'PICKED_UP' && mins(o.at_PICKED_UP) >= 30) delay = 'SLOW_DELIVERY';
  return { ...v, delay_reason: delay };
}

const template = f => `Order ${f.id} status: ${f.status}. ` +
  (f.eta_minutes != null ? `ETA about ${f.eta_minutes} min. ` : '') +
  (f.delay_reason === 'NONE' ? 'No delay detected.' : `Delay reason: ${f.delay_reason}.`);

async function call(messages) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: process.env.AI_MODEL || 'claude-haiku-5-5', max_tokens: 300,
      system: 'You are Tomato support. Call get_order first. State only facts from the tool result and write the status exactly as given.',
      tools: [{ name: 'get_order', description: 'Real data for the current order',
        input_schema: { type: 'object', properties: {} } }], messages })
  });
  if (!res.ok) throw new Error('AI ' + res.status);
  return res.json();
}

async function ask(orderId, question) {
  const f = await facts(orderId);
  let answer = template(f), source = 'rules';
  if (process.env.ANTHROPIC_API_KEY) try {
    const msgs = [{ role: 'user', content: question }];
    const first = await call(msgs);
    const tool = first.content.find(c => c.type === 'tool_use');
    if (tool) {
      msgs.push({ role: 'assistant', content: first.content }, { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: tool.id, content: JSON.stringify(f) }] });
      const text = (await call(msgs)).content.filter(c => c.type === 'text').map(c => c.text).join('');
      // guard: reject answers naming any other status
      const wrong = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']
        .some(s => s !== f.status && text.includes(s));
      if (text.includes(f.status) && !wrong) { answer = text; source = 'llm'; }
    }
  } catch (e) { console.error(e.message); }
  return { answer, source, status: f.status, delay_reason: f.delay_reason };
}
module.exports = { ask, facts };
