import React, { useState, useRef, useEffect } from 'react';
import { Send, Sparkles } from 'lucide-react';
import { offlineAnswer, buildContext, SUGGESTIONS, recommendations } from '../utils/ecomwallah';
import { fmt, pct, chatLLMStream } from '../utils/dataEngine';

export default function EcomWallahPage({ data }) {
  const m = data.metrics || {};
  const [msgs, setMsgs] = useState(() => {
    const top = recommendations(data)[0];
    return [{
      role: 'bot',
      text: `👋 Hi, I'm EcomWallah — your e-commerce insights assistant.\n\nRight now: ${(m.orders||0).toLocaleString()} orders · ${fmt(m.rev)} revenue · delivery ${pct(m.delivRate)} · RTO ${pct(m.rtoRate)}.\n\n🔔 Most urgent: ${top ? `${top.icon} ${top.title}` : 'nothing critical'}.\n\nAsk me anything, or tap a suggestion below.`,
    }];
  });
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const endRef = useRef(null);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [msgs, status]);

  const patchLast = (patch) => setMsgs(ms => {
    const c = [...ms];
    c[c.length - 1] = { ...c[c.length - 1], ...patch };
    return c;
  });

  // This page used to answer ONLY from the offline rule engine, which cannot
  // look anything up (it read "OR" out of "report" and answered with Odisha).
  // It now asks the live AI — which queries the full dataset — like the chat
  // bubble does, and drops to the labelled offline answer only if that fails.
  const ask = async (q) => {
    const text = (q ?? input).trim();
    if (!text || busy) return;
    const history = msgs.slice(1).slice(-8);           // skip the welcome card
    setMsgs(ms => [...ms, { role: 'user', text }, { role: 'bot', text: '' }]);
    setInput('');
    setBusy(true);
    setStatus('🧠 Analysing your question…');
    try {
      await chatLLMStream({
        question: text, context: buildContext(data), history,
        onStatus: (s) => setStatus(s),
        onDelta: (full) => { setStatus(''); patchLast({ text: full }); },
      });
    } catch (err) {
      if (err.status === 429) patchLast({ text: `⏳ ${err.message}` });
      else if (err.partial) patchLast({ text: err.partial });
      else patchLast({ text: offlineAnswer(text, data) });
    } finally {
      setBusy(false);
      setStatus('');
    }
  };

  return (
    <div style={{ display:'flex', flexDirection:'column', height:'100%', maxWidth:920, margin:'0 auto', width:'100%' }}>
      {/* Header */}
      <div style={{ display:'flex', alignItems:'center', gap:12, padding:'4px 4px 14px' }}>
        <div style={{ width:44, height:44, borderRadius:13, background:'var(--accent-grad)', display:'flex', alignItems:'center', justifyContent:'center', fontSize:22, boxShadow:'0 4px 14px rgba(79,70,229,.35)' }}>🤖</div>
        <div>
          <div style={{ fontWeight:800, fontSize:18, color:'var(--text)', display:'flex', alignItems:'center', gap:7 }}>
            EcomWallah <Sparkles size={16} color="var(--accent)"/>
          </div>
          <div style={{ fontSize:12, color:'var(--text3)' }}>Insights & business decisions from your live data</div>
        </div>
      </div>

      {/* Messages */}
      <div style={{ flex:1, overflowY:'auto', display:'flex', flexDirection:'column', gap:12, padding:'4px 2px' }}>
        {msgs.filter(msg => msg.text || msg.role === 'user').map((msg, i) => (
          <div key={i} style={{ display:'flex', justifyContent: msg.role === 'user' ? 'flex-end' : 'flex-start' }}>
            <div style={{
              maxWidth:'82%', whiteSpace:'pre-wrap', lineHeight:1.55, fontSize:13.5,
              padding:'11px 15px', borderRadius:14,
              background: msg.role === 'user' ? 'var(--accent)' : 'var(--surface)',
              color: msg.role === 'user' ? '#fff' : 'var(--text)',
              border: msg.role === 'user' ? 'none' : '1px solid var(--border)',
              borderBottomRightRadius: msg.role === 'user' ? 4 : 14,
              borderBottomLeftRadius: msg.role === 'user' ? 14 : 4,
              boxShadow:'var(--shadow)',
            }}>{msg.text}</div>
          </div>
        ))}
        {busy && status && (
          <div style={{ fontSize:12.5, color:'var(--text3)', padding:'2px 6px' }}>{status}</div>
        )}
        <div ref={endRef}/>
      </div>

      {/* Suggestions */}
      <div style={{ display:'flex', gap:8, flexWrap:'wrap', padding:'10px 2px' }}>
        {SUGGESTIONS.map(s => (
          <button key={s} onClick={() => ask(s)} style={{
            fontSize:12, padding:'6px 12px', borderRadius:20, cursor:'pointer',
            background:'var(--surface)', border:'1px solid var(--border)', color:'var(--text2)' }}>
            {s}
          </button>
        ))}
      </div>

      {/* Security revalidation E-28: say plainly that the question leaves PW. */}
      <div style={{ padding:'0 4px 6px', fontSize:11, lineHeight:1.4, color:'var(--text3)' }}>
        Questions and the figures needed to answer them are processed by an external AI service (Groq). Do not type customer names, phone numbers or other personal data.
      </div>
      {/* Input */}
      <div style={{ display:'flex', gap:10, padding:'4px 2px 2px' }}>
        <input
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') ask(); }}
          placeholder="Ask EcomWallah… e.g. 'which SKUs are declining?'"
          style={{ flex:1, padding:'12px 16px', fontSize:14, color:'var(--text)', background:'var(--surface)',
                   border:'1px solid var(--border)', borderRadius:12, outline:'none' }}/>
        <button onClick={() => ask()} disabled={busy} style={{ display:'flex', alignItems:'center', gap:7, padding:'0 18px',
          opacity: busy ? .6 : 1,
          background:'var(--accent-grad)', color:'#fff', borderRadius:12, fontSize:14, fontWeight:700,
          boxShadow:'0 4px 14px rgba(79,70,229,.35)' }}>
          <Send size={16}/> Ask
        </button>
      </div>
    </div>
  );
}
