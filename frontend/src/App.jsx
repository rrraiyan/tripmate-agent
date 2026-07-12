import { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";

const SESSION_ID = "web-" + Math.random().toString(36).slice(2, 9);

// The four scenarios from the project handout, as clickable tickets.
const SUGGESTIONS = [
  {
    tag: "NO TOOL",
    text: "What's generally the best season to visit Cox's Bazar?",
  },
  {
    tag: "TOOL CALL",
    text: "Weather in Bangkok for the next 5 days — what should I pack?",
  },
  {
    tag: "AMBIGUOUS",
    text: "I want to go somewhere nice",
  },
  {
    tag: "FULL PLAN",
    text: "I have a Bangladeshi passport. Plan a 4-day trip to Bangkok for 2 people in August under $600: visa, weather, top spots, food, hotels, outfits, budget and itinerary.",
  },
];

const TOOL_LABELS = {
  get_weather_forecast: "Weather forecast",
  search_travel_info: "Travel search",
  check_visa_requirements: "Visa check",
  calculate_trip_budget: "Budget calculator",
  find_flights: "Flight search",
  find_hotels: "Hotel search",
  find_places: "Places nearby",
};

function ToolStub({ call }) {
  const args = Object.entries(call.input || {})
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ");
  return (
    <div className="tool-stub" title="The agent decided to call this tool">
      <span className="tool-stub-eyebrow">Tool call</span>
      <span className="tool-stub-name">{TOOL_LABELS[call.tool] || call.tool}</span>
      {args && <span className="tool-stub-args">{args}</span>}
    </div>
  );
}

function Message({ msg }) {
  if (msg.role === "user") {
    return <div className="msg msg-user">{msg.text}</div>;
  }
  const empty = !msg.text && (!msg.tools || msg.tools.length === 0);
  if (msg.streaming && empty) {
    return (
      <div className="msg msg-agent typing">
        <span className="dot" />
        <span className="dot" />
        <span className="dot" />
        <span className="typing-label">planning…</span>
      </div>
    );
  }
  return (
    <div className="msg msg-agent">
      {msg.tools && msg.tools.length > 0 && (
        <div className="tool-strip">
          {msg.tools.map((t, i) => (
            <ToolStub key={i} call={t} />
          ))}
        </div>
      )}
      <div className="agent-body">
        <ReactMarkdown>{msg.text}</ReactMarkdown>
        {msg.streaming && <span className="stream-cursor" />}
      </div>
      {msg.meta && <div className="msg-meta">{msg.meta}</div>}
    </div>
  );
}

function uid() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random());
}

export default function App() {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState(null);
  const endRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    fetch("/health")
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => setHealth({ status: "down" }));
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, busy]);

  async function send(text) {
    const message = (text ?? input).trim();
    if (!message || busy) return;
    setInput("");
    setBusy(true);
    const started = Date.now();

    const agentMsgId = uid();
    setMessages((m) => [
      ...m,
      { role: "user", text: message },
      { role: "agent", id: agentMsgId, text: "", tools: [], streaming: true },
    ]);

    const patch = (fn) =>
      setMessages((m) => m.map((msg) => (msg.id === agentMsgId ? fn(msg) : msg)));

    try {
      const res = await fetch("/chat/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message, sessionId: SESSION_ID }),
      });

      // Validation errors (400) come back as plain JSON, not a stream.
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        patch((msg) => ({
          ...msg,
          streaming: false,
          text: `**Something went wrong.** ${data.error || `HTTP ${res.status}`}`,
          meta: "error",
        }));
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let raw = "";
      let text = "";
      let tools = [];

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        raw += decoder.decode(value, { stream: true });

        let idx;
        while ((idx = raw.indexOf("\n\n")) >= 0) {
          const block = raw.slice(0, idx);
          raw = raw.slice(idx + 2);

          let eventType = "message";
          let dataStr = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventType = line.slice(6).trim();
            else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          let data;
          try {
            data = JSON.parse(dataStr);
          } catch {
            continue;
          }

          if (eventType === "tool_start") {
            tools = [...tools, data];
            patch((msg) => ({ ...msg, tools }));
          } else if (eventType === "token") {
            text += data.text;
            patch((msg) => ({ ...msg, text }));
          } else if (eventType === "done") {
            const secs = ((Date.now() - started) / 1000).toFixed(1);
            const finalTools = data.toolsUsed || tools;
            const toolCount = finalTools.length;
            patch((msg) => ({
              ...msg,
              streaming: false,
              text: data.reply ?? text,
              tools: finalTools,
              meta: `${toolCount === 0 ? "no tools" : toolCount + (toolCount === 1 ? " tool call" : " tool calls")} · ${secs}s`,
            }));
          } else if (eventType === "error") {
            patch((msg) => ({
              ...msg,
              streaming: false,
              text: `**Something went wrong.** ${data.error || ""}\n\n${data.detail || ""}`,
              meta: "error",
            }));
          }
        }
      }
    } catch (err) {
      patch((msg) => ({
        ...msg,
        streaming: false,
        text: "**Can't reach the agent backend.** Make sure the Express server is running (`npm start` in `backend/`), then try again.",
        meta: "connection error",
      }));
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  }

  async function newTrip() {
    await fetch("/chat/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: SESSION_ID }),
    }).catch(() => {});
    setMessages([]);
    inputRef.current?.focus();
  }

  const online = health && health.status === "ok";

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="brand-name">TripMate</span>
          <span className="brand-route">DAC → ANYWHERE</span>
        </div>
        <div className="topbar-right">
          <span className={"status " + (online ? "status-ok" : "status-down")}>
            <span className="status-dot" />
            {online ? health.model : "backend offline"}
          </span>
          {messages.length > 0 && (
            <button className="btn-ghost" onClick={newTrip}>
              New trip
            </button>
          )}
        </div>
      </header>

      <main className="feed">
        {messages.length === 0 && (
          <div className="welcome">
            <h1>Where are we going?</h1>
            <p>
              An AI agent that checks visas, forecasts weather, finds spots to
              visit, food and hotels, plans outfits and budgets your whole trip.
            </p>
            <div className="tickets">
              {SUGGESTIONS.map((s) => (
                <button key={s.tag} className="ticket" onClick={() => send(s.text)} disabled={busy}>
                  <span className="ticket-tag">{s.tag}</span>
                  <span className="ticket-text">{s.text}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg, i) => (
          <Message key={msg.id || i} msg={msg} />
        ))}

        <div ref={endRef} />
      </main>

      <footer className="composer">
        <textarea
          ref={inputRef}
          rows={1}
          value={input}
          placeholder='Try: "Plan a weekend in Sylhet for 3 friends"'
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          disabled={busy}
        />
        <button
          className="btn-send"
          onClick={() => send()}
          disabled={busy || !input.trim()}
          aria-label="Send message"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M3 11.5 21 3l-8.5 18-2.4-7.1L3 11.5Z" fill="currentColor" />
          </svg>
        </button>
      </footer>
    </div>
  );
}
