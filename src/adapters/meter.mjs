// Usage metering for CLI wake streams. Only known machine events are parsed;
// message contents, tool output and oversized lines are discarded.
function validCount(n) { return Number.isSafeInteger(n) && n >= 0 && n <= 1e12; }

export function cliMeter(kind) {
  let pending = '', discard = false, sessionId, usage;
  function consume(line) {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    const dsh = kind === 'dsh';
    if (dsh && e?.type === 'session' && typeof e.sessionId === 'string') sessionId = e.sessionId;
    if (dsh ? !(e?.type === 'status' && e.phase === 'step_end') : kind !== 'codex' || e?.type !== 'turn.completed') return;
    const i = dsh ? e.usage?.inputTokens : e.usage?.input_tokens;
    const o = dsh ? e.usage?.outputTokens : e.usage?.output_tokens;
    if (!validCount(i) || !validCount(o)) return;
    usage = { tokensIn: (usage?.tokensIn || 0) + i, tokensOut: (usage?.tokensOut || 0) + o };
  }
  function push(chunk) {
    const parts = chunk.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (!discard) pending += parts[i];
      if (pending.length > 524288) { discard = true; pending = ''; }
      if (i === parts.length - 1) break;
      if (!discard) consume(pending);
      pending = ''; discard = false;
    }
  }
  return { push, finish() { push('\n'); return { sessionId, usage }; } };
}
