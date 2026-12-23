// Conversations with the agent CLIs: one thread per bot, one answer at a time.
const fs = require('fs');
const path = require('path');
const agents = require('./agents');

const MAX_MESSAGES = 100;

// threads: bot id -> { sessionId, messages }, saved by onChange.
// onChange({ save }): something to show; save is true once it's worth writing to disk.
function createChats({ threads, dataDir, onChange, onReply }) {
  let busy = null; // { id, cancel } while an agent is answering
  const thread = (id) => (threads[id] ||= { sessionId: null, messages: [] });

  function add(t, msg) {
    t.messages.push({ ts: Date.now(), ...msg });
    if (t.messages.length > MAX_MESSAGES) t.messages.splice(0, t.messages.length - MAX_MESSAGES);
  }

  async function send(p, { text, attachments = [] }) {
    if (p.type !== 'cli' || busy || !(text.trim() || attachments.length)) return;
    const t = thread(p.id);
    add(t, { role: 'user', text, attachments });
    const workDir = path.join(dataDir, 'workspace', p.id);
    try {
      fs.mkdirSync(workDir, { recursive: true });
      const job = agents.run(p.agent, { text, attachments, sessionId: t.sessionId, workDir });
      busy = { id: p.id, cancel: job.cancel };
      onChange({ save: false });
      const r = await job.promise;
      t.sessionId = r.sessionId || t.sessionId;
      add(t, { role: 'assistant', text: r.text });
      onReply(p.id);
    } catch (err) {
      add(t, { role: 'system', text: err.message });
    } finally {
      busy = null;
      onChange({ save: true });
    }
  }

  // Start over. Not while it's answering, or the answer would land in the new thread.
  function clear(id) {
    if (busy?.id === id) return;
    delete threads[id];
    onChange({ save: true });
  }

  return {
    send,
    clear,
    cancel: () => busy?.cancel(),
    messages: (id) => thread(id).messages,
    get busyId() { return busy?.id ?? null; },
  };
}

module.exports = { createChats };
