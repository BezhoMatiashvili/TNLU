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

  // Up to this width (or this height: a phone in landscape) the open panel is a full-screen sheet
  // instead of the floating box.
  var SHEET_QUERY = "(max-width: 480px), (max-height: 500px)";

  var style = document.createElement("style");
  style.textContent =
    // The env() offsets lift the launcher (and the panel above it) clear of the home indicator on
    // pages that draw under it (viewport-fit=cover); everywhere else they are 0.
    "#tnlu-chat-bubble{position:fixed;bottom:20px;bottom:calc(20px + env(safe-area-inset-bottom, 0px));right:20px;" +
    "width:56px;height:56px;border-radius:50%;" +
    "background:#111827;color:#fff;display:flex;align-items:center;justify-content:center;cursor:pointer;" +
    "box-shadow:0 4px 14px rgba(0,0,0,.25);z-index:2147483000;font-size:24px;border:none;}" +
    "#tnlu-chat-panel{position:fixed;bottom:88px;bottom:calc(88px + env(safe-area-inset-bottom, 0px));right:20px;" +
    "width:320px;max-width:calc(100vw - 40px);" +
    "height:440px;max-height:calc(100vh - 120px);max-height:calc(100dvh - 120px);background:#fff;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.25);" +
    // color-scheme:light — the panel is always light, so a dark-mode page (this dashboard's /chat, or
    // a host site) mustn't restyle its native input with light text on the white form row.
    "display:none;flex-direction:column;overflow:hidden;z-index:2147483000;font-family:system-ui,sans-serif;" +
    "color-scheme:light;color:#111827;}" +
    "#tnlu-chat-panel.open{display:flex;}" +
    "#tnlu-chat-header{background:#111827;color:#fff;padding:12px 14px;font-size:14px;font-weight:600;}" +
    // Shown only in the phone sheet, where the launcher is hidden. Fully reset, since a host
    // page's own button styles would otherwise reach it.
    "#tnlu-chat-close{display:none;align-items:center;justify-content:center;flex-shrink:0;width:52px;height:52px;" +
    "margin:0;padding:0;border:none;border-radius:0;background:none;color:#fff;cursor:pointer;}" +
    "#tnlu-chat-close svg{display:block;width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;}" +
    "#tnlu-chat-messages{flex:1;overflow-y:auto;overscroll-behavior:contain;padding:10px;font-size:15px;" +
    "display:flex;flex-direction:column;gap:8px;}" +
    // pre-wrap: replies put each "• " bullet on its own line. anywhere: a long URL wraps.
    ".tnlu-msg{max-width:80%;padding:8px 10px;border-radius:8px;line-height:1.4;white-space:pre-wrap;" +
    "word-wrap:break-word;overflow-wrap:anywhere;}" +
    ".tnlu-msg.user{align-self:flex-end;background:#111827;color:#fff;}" +
    ".tnlu-msg.bot{align-self:flex-start;background:#f1f1f4;color:#111827;}" +
    "#tnlu-chat-form{display:flex;border-top:1px solid #e5e7eb;}" +
    // 16px: iOS zooms into any focused field under that, and the page stays zoomed.
    "#tnlu-chat-input{flex:1;min-width:0;border:none;padding:10px;font-size:16px;outline:none;background:#fff;color:#111827;}" +
    "#tnlu-chat-input::placeholder{color:#6b7280;opacity:1;}" +
    "#tnlu-chat-send{min-height:44px;border:none;background:#111827;color:#fff;padding:0 16px;cursor:pointer;font-size:15px;}" +
    "#tnlu-chat-send:disabled{opacity:.6;cursor:default;}" +
    ".tnlu-msg.tnlu-img{padding:4px;max-width:85%;}" +
    ".tnlu-msg img{display:block;max-width:100%;height:auto;border-radius:6px;}" +
    ".tnlu-msg .tnlu-img-caption{font-size:12px;color:#6b7280;padding:2px 4px 0;}" +
    ".tnlu-typing span{display:inline-block;width:6px;height:6px;margin:0 2px;border-radius:50%;background:#9ca3af;" +
    "vertical-align:middle;animation:tnlu-typing 1.2s infinite;}" +
    ".tnlu-typing span:nth-child(2){animation-delay:.2s;}" +
    ".tnlu-typing span:nth-child(3){animation-delay:.4s;}" +
    "@keyframes tnlu-typing{0%,80%,100%{opacity:.3;}40%{opacity:1;}}" +
    "@media (prefers-reduced-motion:reduce){.tnlu-typing span{animation:none;}}" +
    // Phones: the open panel fills the screen (fitSheet below sizes it to the visual viewport)
    // and carries its own close button in place of the launcher.
    "@media " + SHEET_QUERY + "{" +
    "#tnlu-chat-panel.open{top:0;right:0;bottom:0;left:0;width:100%;max-width:none;height:100vh;height:100dvh;" +
    "max-height:none;border-radius:0;}" +
    "#tnlu-chat-bubble.tnlu-open{display:none;}" +
    "#tnlu-chat-header{display:flex;align-items:center;justify-content:space-between;min-height:52px;" +
    "padding:0 0 0 16px;font-size:16px;}" +
    "#tnlu-chat-close{display:flex;}" +
    "#tnlu-chat-form{padding-bottom:env(safe-area-inset-bottom, 0px);}" +
    "#tnlu-chat-panel.tnlu-keyboard #tnlu-chat-form{padding-bottom:0;}" +
    "}";
  document.head.appendChild(style);

  var bubble = document.createElement("button");
  bubble.id = "tnlu-chat-bubble";
  bubble.setAttribute("aria-label", "Open chat");
  bubble.setAttribute("aria-expanded", "false");
  bubble.textContent = "💬";

  var panel = document.createElement("div");
  panel.id = "tnlu-chat-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-labelledby", "tnlu-chat-title");
  panel.innerHTML =
    '<div id="tnlu-chat-header"><span id="tnlu-chat-title">Chat with us</span>' +
    '<button id="tnlu-chat-close" type="button" aria-label="Close chat">' +
    '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><path d="M6 6l12 12M18 6 6 18"/></svg>' +
    "</button></div>" +
    '<div id="tnlu-chat-messages"></div>' +
    '<form id="tnlu-chat-form">' +
    '<input id="tnlu-chat-input" type="text" placeholder="Type a message…" autocomplete="off" enterkeyhint="send" />' +
    '<button id="tnlu-chat-send" type="submit">Send</button>' +
    "</form>";

  document.body.appendChild(bubble);
  document.body.appendChild(panel);

  var messagesEl = panel.querySelector("#tnlu-chat-messages");
  var formEl = panel.querySelector("#tnlu-chat-form");
  var inputEl = panel.querySelector("#tnlu-chat-input");
  var sendEl = panel.querySelector("#tnlu-chat-send");
  var closeEl = panel.querySelector("#tnlu-chat-close");

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // An on-screen keyboard shrinks only the visual viewport (100dvh doesn't move), so while the
  // sheet is open it follows window.visualViewport, which keeps the input row above the keyboard.
  var sheetMedia = window.matchMedia(SHEET_QUERY);
  var viewport = window.visualViewport;

  function fitSheet() {
    if (!viewport || !sheetMedia.matches || !panel.classList.contains("open")) {
      panel.style.top = "";
      panel.style.height = "";
      panel.classList.remove("tnlu-keyboard");
      return;
    }
    // A thread that was at its newest message stays there as the keyboard squeezes it.
    var pinned = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 24;
    panel.style.top = viewport.offsetTop + "px";
    panel.style.height = viewport.height + "px";
    // With the keyboard up (the visual viewport well short of the layout one, whatever iOS has
    // panned it to) the sheet no longer reaches the home indicator, so that inset would only
    // leave a gap above the keys.
    panel.classList.toggle("tnlu-keyboard", window.innerHeight - viewport.height > 100);
    if (pinned) scrollToBottom();
  }

  // The phone sheet covers the whole page, so it acts as a modal dialog: assistive tech is told
  // so, and the host page behind it can't scroll (which would also toggle the browser toolbars
  // and resize the sheet mid-drag).
  var rootOverflow = null;
  function syncModal() {
    if (panel.classList.contains("open") && sheetMedia.matches) {
      panel.setAttribute("aria-modal", "true");
      if (rootOverflow === null) {
        rootOverflow = document.documentElement.style.overflow;
        document.documentElement.style.overflow = "hidden";
      }
    } else {
      panel.removeAttribute("aria-modal");
      if (rootOverflow !== null) {
        document.documentElement.style.overflow = rootOverflow;
        rootOverflow = null;
      }
    }
  }

  function onSheetChange() {
    fitSheet();
    syncModal();
  }
  if (sheetMedia.addEventListener) sheetMedia.addEventListener("change", onSheetChange);
  else if (sheetMedia.addListener) sheetMedia.addListener(onSheetChange);

  function setOpen(open) {
    panel.classList.toggle("open", open);
    bubble.classList.toggle("tnlu-open", open);
    bubble.setAttribute("aria-expanded", open ? "true" : "false");
    if (viewport) {
      if (open) {
        viewport.addEventListener("resize", fitSheet);
        viewport.addEventListener("scroll", fitSheet);
      } else {
        viewport.removeEventListener("resize", fitSheet);
        viewport.removeEventListener("scroll", fitSheet);
      }
    }
    fitSheet();
    syncModal();
    // A hidden thread can't be scrolled, so replies that landed while closed would open mid-thread.
    if (open) scrollToBottom();
    // The sheet hides the launcher that had focus; move focus into the dialog instead of letting
    // it drop to <body>. Its close button, so the phone keyboard doesn't pop up uninvited.
    if (open && sheetMedia.matches) closeEl.focus();
  }

  bubble.addEventListener("click", function () {
    setOpen(!panel.classList.contains("open"));
  });

  closeEl.addEventListener("click", function () {
    setOpen(false);
    bubble.focus();
  });

  document.addEventListener("keydown", function (event) {
    if (event.key !== "Escape" || !panel.classList.contains("open")) return;
    setOpen(false);
    bubble.focus();
  });

  function appendMessage(text, who) {
    var div = document.createElement("div");
    div.className = "tnlu-msg " + who;
    div.textContent = text;
    messagesEl.appendChild(div);
    scrollToBottom();
  }

  // Product photos come back as { url, alt, width, height } entries. Built with
  // createElement (never innerHTML), and only for URLs under the app's own public
  // image route, so the widget can never be made to load an image from elsewhere.
  var IMAGE_PATH_PREFIX = "/api/product-images/";
  function appendImages(images) {
    if (!Array.isArray(images)) return;
    images.forEach(function (image) {
      if (!image || typeof image.url !== "string" || image.url.indexOf(IMAGE_PATH_PREFIX) !== 0) return;
      var wrap = document.createElement("div");
      wrap.className = "tnlu-msg bot tnlu-img";
      var link = document.createElement("a");
      link.href = apiBase + image.url;
      link.target = "_blank";
      link.rel = "noopener";
      var img = document.createElement("img");
      img.src = apiBase + image.url;
      img.alt = typeof image.alt === "string" ? image.alt : "";
      img.loading = "lazy";
      if (image.width && image.height) {
        img.width = image.width;
        img.height = image.height;
      }
      // A photo grows the thread once it loads: follow it only if the reader was at the newest
      // message, not if they had scrolled up to reread something.
      img.addEventListener("load", function () {
        if (messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < img.offsetHeight + 24) {
          scrollToBottom();
        }
      });
      link.appendChild(img);
      wrap.appendChild(link);
      if (typeof image.alt === "string" && image.alt) {
        var caption = document.createElement("div");
        caption.className = "tnlu-img-caption";
        caption.textContent = image.alt;
        wrap.appendChild(caption);
      }
      messagesEl.appendChild(wrap);
    });
    scrollToBottom();
  }

  // While a reply is on its way, Send is disabled (a slow network mustn't turn one message into
  // two) and a typing bubble shows it's in hand. The input stays usable: disabling a focused
  // field would drop the phone keyboard after every message.
  var sending = false;
  var typingEl = null;
  function setSending(on) {
    sending = on;
    sendEl.disabled = on;
    if (on && !typingEl) {
      typingEl = document.createElement("div");
      typingEl.className = "tnlu-msg bot tnlu-typing";
      for (var i = 0; i < 3; i++) typingEl.appendChild(document.createElement("span"));
      messagesEl.appendChild(typingEl);
      scrollToBottom();
    } else if (!on && typingEl) {
      typingEl.remove();
      typingEl = null;
    }
  }

  // Tapping Send would otherwise move focus off the input and close the phone keyboard.
  sendEl.addEventListener("mousedown", function (e) {
    e.preventDefault();
  });

  formEl.addEventListener("submit", function (e) {
    e.preventDefault();
    // Checked before the input is read, so anything typed meanwhile waits there for the next send.
    if (sending) return;
    var text = inputEl.value.trim();
    if (!text) return;
    inputEl.value = "";
    appendMessage(text, "user");
    setSending(true);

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
        setSending(false);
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
          appendImages(result.data.images);
        } else {
          appendMessage(result.data.error || "Something went wrong.", "bot");
        }
      })
      .catch(function () {
        setSending(false);
        appendMessage("Network error — please try again.", "bot");
      });
  });
})();
