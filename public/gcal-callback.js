(function () {
  var params = new URLSearchParams(window.location.search);
  var code = params.get("code") || "";
  var state = params.get("state") || "";
  var error = params.get("error") || "";
  var payload = {
    type: "gcal-oauth-callback",
    code: code,
    state: state,
    error: error,
    at: Date.now()
  };

  var delivered = false;
  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, window.location.origin);
      delivered = true;
    }
  } catch {
    delivered = false;
  }

  if (delivered) {
    var el = document.getElementById("status");
    if (el) el.textContent = "Collegamento completato. Puoi chiudere questa finestra.";
    window.close();
    return;
  }

  // Fallback per mobile / PWA standalone o popup senza window.opener: salva in localStorage e torna all'app.
  try {
    window.localStorage.setItem("studyos-gcal-pending", JSON.stringify(payload));
  } catch {
    // ignore storage errors
  }
  window.location.replace("./");
})();
