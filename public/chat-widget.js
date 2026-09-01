(function () {
  "use strict";

  var STORAGE_KEY = "tnlu_chat_session_id";
  var scriptEl = document.currentScript;
  var apiBase = (scriptEl && scriptEl.getAttribute("data-api-base")) || "";

  // The server mints sessionId (a high-entropy bearer token for this
  // conversation) and returns it on first reply; we just persist whatever it
  // gives us. We never invent one ourselves — a client-chosen id wouldn't be
  // recognized as an existing conversation anyway, so it would only start a
  // fresh one instead of resuming the visitor's actual history.
  var sessionId = null;
  try {
    sessionId = localStorage.getItem(STORAGE_KEY);
  } catch {
    sessionId = null;
  }

  var style = document.createElement("style");
  style.textContent =
    "#tnlu-chat-bubble{position:fixed;bottom:20px;right:20px;width:56px;height:56px;border-radius:50%;" +
    "background:#111827;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;" +
    "box-shadow:0 4px 14px rgba(0,0,0,.25);z-index:2147483000;font-size:24px;border:none;}" +
    "#tnlu-chat-panel{position:fixed;bottom:88px;right:20px;width:320px;max-width:calc(100vw - 40px);" +
    "height:440px;max-height:calc(100vh - 120px);background:#fff;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.25);" +
    "display:none;flex-direction:column;overflow:hidden;z-index:2147483000;font-family:system-ui,sans-serif;}" +
    "#tnlu-chat-panel.open{display:flex;}" +
    "#tnlu-chat-header{background:#111827;color:#fff;padding:12px 14px;font-size:14px;font-weight:600;}" +
    "#tnlu-chat-messages{flex:1;overflow-y:auto;padding:10px;font-size:13px;display:flex;flex-direction:column;gap:8px;}" +
    ".tnlu-msg{max-width:80%;padding:8px 10px;border-radius:8px;line-height:1.4;word-wrap:break-word;}" +
    ".tnlu-msg.user{align-self:flex-end;background:#111827;color:#fff;}" +
    ".tnlu-msg.bot{align-self:flex-start;background:#f1f1f4;color:#111827;}" +
    "#tnlu-chat-form{display:flex;border-top:1px solid #e5e7eb;}" +
    "#tnlu-chat-input{flex:1;border:none;padding:10px;font-size:13px;outline:none;}" +
    "#tnlu-chat-send{border:none;background:#111827;color:#fff;padding:0 14px;cursor:pointer;font-size:13px;}";
  document.head.appendChild(style);

  var bubble = document.createElement("button");
  bubble.id = "tnlu-chat-bubble";
  bubble.setAttribute("aria-label", "Open chat");
  bubble.textContent = "💬";

  var panel = document.createElement("div");
  panel.id = "tnlu-chat-panel";
  panel.innerHTML =
    '<div id="tnlu-chat-header">Chat with us</div>' +
    '<div id="tnlu-chat-messages"></div>' +
    '<form id="tnlu-chat-form">' +
    '<input id="tnlu-chat-input" type="text" placeholder="Type a message…" autocomplete="off" />' +
    '<button id="tnlu-chat-send" type="submit">Send</button>' +
    "</form>";

  document.body.appendChild(bubble);
  document.body.appendChild(panel);

  var messagesEl = panel.querySelector("#tnlu-chat-messages");
  var formEl = panel.querySelector("#tnlu-chat-form");
  var inputEl = panel.querySelector("#tnlu-chat-input");

  bubble.addEventListener("click", function () {
    panel.classList.toggle("open");
  });

  function appendMessage(text, who) {
    var div = document.createElement("div");
    div.className = "tnlu-msg " + who;
    div.textContent = text;
    messagesEl.appendChild(div);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  formEl.addEventListener("submit", function (e) {
    e.preventDefault();
    var text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    appendMessage(text, "user");

    fetch(apiBase + "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: sessionId || undefined, message: text }),
    })
      .then(function (res) {
        return res.json().then(function (data) {
          return { ok: res.ok, data: data };
        });
      })
      .then(function (result) {
        if (result.ok) {
          if (result.data.sessionId) {
            sessionId = result.data.sessionId;
            try {
              localStorage.setItem(STORAGE_KEY, sessionId);
            } catch {
              /* localStorage unavailable — session just won't persist across page loads */
            }
          }
          appendMessage(result.data.reply, "bot");
        } else {
          appendMessage(result.data.error || "Something went wrong.", "bot");
        }
      })
      .catch(function () {
        appendMessage("Network error — please try again.", "bot");
      });
  });
})();
