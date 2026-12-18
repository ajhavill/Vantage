/* Vantage CRM — form renderer for websites and the hosted page (f.html).
 *
 * On any website:
 *   <script src="https://<vantage site>/assets/crm/embed.js" data-form="<slug>" async></script>
 * renders the published form right where the tag sits. f.html uses the same code via
 * window.VantageForm.render(el, slug, {landing: true}).
 *
 * No third-party scripts, no cookies. The form definition and the submission both go
 * to /.netlify/functions/crm-form on the Vantage site that served this file.
 */
(function () {
  "use strict";
  if (window.VantageForm && window.VantageForm.render) { scan(); return; }

  var me = document.currentScript;
  var BASE = (function () {
    try { return me && me.src ? new URL(me.src, location.href).origin : location.origin; } catch (e) { return location.origin; }
  })();
  var API = BASE + "/.netlify/functions/crm-form";

  function esc(s) {
    return (s == null ? "" : String(s)).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function safeImg(u) { return /^https?:\/\/[^\s"'<>]+$/i.test(String(u || "")) ? String(u) : ""; }
  function paras(t) {
    return String(t || "").split(/\n{2,}/).map(function (p) { return p.trim(); }).filter(Boolean)
      .map(function (p) { return "<p>" + esc(p).replace(/\n/g, "<br>") + "</p>"; }).join("");
  }

  var CSS = ".vf{--vf-primary:#1F2937;--vf-accent:#B08D57;--vf-bg:#F7F5F0;font:16px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:var(--vf-primary);max-width:560px;box-sizing:border-box}" +
    ".vf *{box-sizing:border-box}" +
    ".vf-card{background:#fff;border:1px solid rgba(0,0,0,.09);border-radius:14px;padding:22px 20px}" +
    ".vf-field{margin:0 0 14px}" +
    ".vf-field>label,.vf-lbl{display:block;font-weight:600;font-size:14px;margin:0 0 6px}" +
    ".vf-req{color:#B42318;margin-left:2px}" +
    ".vf input[type=text],.vf input[type=email],.vf input[type=tel],.vf select,.vf textarea{width:100%;font:inherit;font-size:16px;padding:11px 12px;border:1px solid rgba(0,0,0,.2);border-radius:9px;background:#fff;color:inherit}" +
    ".vf textarea{min-height:110px;resize:vertical}" +
    ".vf input:focus,.vf select:focus,.vf textarea:focus{outline:2px solid var(--vf-accent);outline-offset:1px;border-color:var(--vf-accent)}" +
    ".vf-check{display:flex;gap:10px;align-items:flex-start;font-size:14px;margin:0 0 14px}" +
    ".vf-check input{width:20px;height:20px;margin:2px 0 0;flex:none;accent-color:var(--vf-accent)}" +
    ".vf-btn{display:inline-block;width:100%;font:inherit;font-weight:700;font-size:16px;padding:13px 18px;border:0;border-radius:10px;background:var(--vf-accent);color:#fff;cursor:pointer;min-height:48px}" +
    ".vf-btn:disabled{opacity:.6;cursor:default}" +
    ".vf-btn:focus-visible{outline:3px solid var(--vf-primary);outline-offset:2px}" +
    ".vf-err{color:#B42318;font-size:14px;margin:0 0 12px;min-height:0}" +
    ".vf-err:empty{display:none}" +
    ".vf-done{font-size:17px;padding:8px 0}" +
    ".vf-hp{position:absolute!important;left:-10000px!important;width:1px;height:1px;overflow:hidden}" +
    ".vf-land h1{font-size:30px;line-height:1.2;margin:0 0 12px}" +
    ".vf-land img{display:block;width:100%;height:auto;border-radius:12px;margin:0 0 16px}" +
    ".vf-land ul{padding-left:20px;margin:0 0 18px}.vf-land li{margin:0 0 6px}" +
    ".vf-land p{margin:0 0 12px}" +
    "@media(min-width:820px){.vf.vf-wide{max-width:1000px;display:grid;grid-template-columns:1.1fr .9fr;gap:36px;align-items:start}.vf-land h1{font-size:36px}}";
  function injectCss() {
    if (document.getElementById("vf-css")) return;
    var s = document.createElement("style"); s.id = "vf-css"; s.textContent = CSS;
    (document.head || document.documentElement).appendChild(s);
  }

  function fieldHtml(f, uid) {
    var id = uid + "-" + f.key.replace(/[^a-z0-9_-]/gi, "");
    var req = f.required ? ' required aria-required="true"' : "";
    var star = f.required ? '<span class="vf-req" aria-hidden="true">*</span>' : "";
    var name = ' name="' + esc(f.key) + '" id="' + id + '"';
    if (f.type === "checkbox") {
      return '<div class="vf-check"><input type="checkbox"' + name + req + '><label for="' + id + '">' + esc(f.label) + star + "</label></div>";
    }
    var input;
    if (f.type === "textarea") input = "<textarea" + name + req + ' rows="4"></textarea>';
    else if (f.type === "select") {
      input = "<select" + name + req + '><option value="">Choose…</option>' + (f.options || []).map(function (o) { return '<option value="' + esc(o) + '">' + esc(o) + "</option>"; }).join("") + "</select>";
    } else {
      var t = f.type === "email" ? "email" : f.type === "phone" ? "tel" : "text";
      var ac = f.type === "email" ? "email" : f.type === "phone" ? "tel" : /name/i.test(f.key) ? "name" : /company|organization/i.test(f.key) ? "organization" : /title/i.test(f.key) ? "organization-title" : "on";
      input = '<input type="' + t + '"' + name + req + ' autocomplete="' + ac + '"' + (t === "email" ? ' inputmode="email"' : t === "tel" ? ' inputmode="tel"' : "") + ">";
    }
    return '<div class="vf-field"><label for="' + id + '">' + esc(f.label) + star + "</label>" + input + "</div>";
  }

  function draw(el, form, opts) {
    injectCss();
    var uid = "vf" + Math.random().toString(36).slice(2, 8);
    var b = form.brand || {};
    var started = Date.now();
    var formHtml = '<form class="vf-card" novalidate>' +
      (opts.landing ? "" : '<h2 style="margin:0 0 14px;font-size:20px">' + esc(form.name) + "</h2>") +
      form.fields.map(function (f) { return fieldHtml(f, uid); }).join("") +
      (form.consent_text ? '<div class="vf-check"><input type="checkbox" name="__consent" id="' + uid + '-consent"' + (form.consent_required ? ' required aria-required="true"' : "") +
        '><label for="' + uid + '-consent">' + esc(form.consent_text) + "</label></div>" : "") +
      '<div class="vf-hp" aria-hidden="true"><label>Leave this empty<input type="text" name="__website_url" tabindex="-1" autocomplete="off"></label></div>' +
      '<div class="vf-err" role="alert" aria-live="assertive"></div>' +
      '<button type="submit" class="vf-btn">' + esc(form.submit_label || "Send") + "</button></form>";
    var land = "";
    if (opts.landing && form.landing) {
      var L = form.landing;
      land = '<div class="vf-land">' + (L.headline ? "<h1>" + esc(L.headline) + "</h1>" : "<h1>" + esc(form.name) + "</h1>") +
        (safeImg(L.image) ? '<img src="' + esc(safeImg(L.image)) + '" alt="">' : "") + paras(L.body) +
        ((L.bullets || []).length ? "<ul>" + L.bullets.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>" : "") + "</div>";
    }
    el.innerHTML = '<div class="vf' + (land ? " vf-wide" : "") + '">' + land + "<div>" + formHtml + "</div></div>";
    var root = el.querySelector(".vf");
    root.style.setProperty("--vf-primary", b.primary || "#1F2937");
    root.style.setProperty("--vf-accent", b.accent || "#B08D57");
    root.style.setProperty("--vf-bg", b.background || "#F7F5F0");

    var f = el.querySelector("form"), err = el.querySelector(".vf-err"), btn = el.querySelector(".vf-btn");
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      err.textContent = "";
      var data = {}, missing = null;
      form.fields.forEach(function (fd) {
        var inp = f.querySelector('[name="' + fd.key.replace(/"/g, "") + '"]');
        if (!inp) return;
        var v = fd.type === "checkbox" ? inp.checked : inp.value.trim();
        if (fd.required && (v === "" || v === false) && !missing) missing = inp;
        if (v !== "" && v !== false) data[fd.key] = v;
      });
      var c = f.querySelector('[name="__consent"]');
      if (!missing && c && c.required && !c.checked) missing = c;
      if (missing) { err.textContent = "Please fill in the required fields."; missing.setAttribute("aria-invalid", "true"); missing.focus(); return; }
      var em = f.querySelector('input[type=email]');
      if (em && em.value && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(em.value.trim())) { err.textContent = "Please check the email address."; em.focus(); return; }
      btn.disabled = true; var label = btn.textContent; btn.textContent = "Sending…";
      fetch(API, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: form.slug, token: form.token || "", data: data, consent: !!(c && c.checked), started_at: started, hp: (f.querySelector('[name="__website_url"]') || {}).value || "" })
      }).then(function (r) { return r.json().catch(function () { return { ok: false }; }); }).then(function (j) {
        if (j && j.ok && j.redirect) { location.href = j.redirect; return; }
        if (j && j.ok) {
          f.innerHTML = '<p class="vf-done" role="status" tabindex="-1">' + esc(j.message || "Thank you.") + "</p>";
          var d = f.querySelector(".vf-done"); if (d) d.focus();
          return;
        }
        btn.disabled = false; btn.textContent = label;
        err.textContent = (j && j.error) || "Sorry, that didn't go through. Please try again.";
      }).catch(function () {
        btn.disabled = false; btn.textContent = label;
        err.textContent = "We couldn't reach the server. Check your connection and try again.";
      });
    });
    return form;
  }

  // load a published form into el. opts: {landing: show the landing-page copy}
  function render(el, slug, opts) {
    opts = opts || {};
    el.innerHTML = '<p style="color:#888;font:14px sans-serif">Loading…</p>';
    return fetch(API + "?s=" + encodeURIComponent(slug)).then(function (r) { return r.json(); }).then(function (j) {
      if (!j || !j.ok || !j.form) { el.innerHTML = '<p style="font:15px sans-serif">This form isn\u2019t available right now.</p>'; return null; }
      return draw(el, j.form, opts);
    }).catch(function () { el.innerHTML = '<p style="font:15px sans-serif">This form couldn\u2019t load. Please refresh the page.</p>'; return null; });
  }

  function scan() {
    var tags = document.querySelectorAll("script[data-form]:not([data-vf-done])");
    Array.prototype.forEach.call(tags, function (s) {
      s.setAttribute("data-vf-done", "1");
      var slug = s.getAttribute("data-form");
      if (!/^[a-z0-9][a-z0-9-]{2,60}$/.test(slug || "")) return;
      var box = document.createElement("div");
      s.parentNode.insertBefore(box, s.nextSibling);
      window.VantageForm.render(box, slug, { landing: s.getAttribute("data-landing") === "true" });
    });
  }

  window.VantageForm = { render: render, _draw: draw };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan); else scan();
})();
