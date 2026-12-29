(function () {
  "use strict";

  var RESET_DELAY = 2400;
  var statusEl = document.getElementById("copy-status");
  var resetTimers = new WeakMap();
  var announceTimer = null;

  function announce(message) {
    if (!statusEl) return;
    if (announceTimer) window.clearTimeout(announceTimer);
    statusEl.textContent = "";
    announceTimer = window.setTimeout(function () {
      statusEl.textContent = message;
      announceTimer = null;
    }, 30);
  }

  function selectNodeText(node) {
    if (!window.getSelection || !document.createRange) return;
    var range = document.createRange();
    range.selectNodeContents(node);
    var selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function legacyCopy(text) {
    var area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.setAttribute("aria-hidden", "true");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (err) {
      ok = false;
    }
    document.body.removeChild(area);
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(
        function () {
          return true;
        },
        function () {
          return legacyCopy(text);
        }
      );
    }
    return Promise.resolve(legacyCopy(text));
  }

  function setButtonState(button, state, label) {
    if (state) {
      button.setAttribute("data-state", state);
    } else {
      button.removeAttribute("data-state");
    }
    button.textContent = label;
  }

  function scheduleReset(button) {
    var previous = resetTimers.get(button);
    if (previous) window.clearTimeout(previous);
    var timer = window.setTimeout(function () {
      resetTimers.delete(button);
      setButtonState(button, null, button.getAttribute("data-idle-label"));
    }, RESET_DELAY);
    resetTimers.set(button, timer);
  }

  function handleCopy(button) {
    var idleLabel = button.getAttribute("data-idle-label") || "Copy";
    var targetId = button.getAttribute("data-copy-target");
    var target = targetId ? document.getElementById(targetId) : null;

    if (!target) {
      setButtonState(button, "failed", "Nothing to copy");
      announce("Nothing to copy.");
      scheduleReset(button);
      return;
    }

    var text = target.textContent || "";

    copyText(text).then(function (ok) {
      if (ok) {
        setButtonState(button, "copied", "Copied");
        announce("Copied to clipboard.");
      } else {
        setButtonState(button, "failed", "Copy failed");
        selectNodeText(target);
        announce("Copy failed. The text is selected so you can copy it with Ctrl+C.");
      }
      scheduleReset(button);
    });
  }

  var buttons = document.querySelectorAll(".copy-btn[data-copy-target]");
  Array.prototype.forEach.call(buttons, function (button) {
    if (!button.getAttribute("data-idle-label")) {
      button.setAttribute("data-idle-label", button.textContent.trim());
    }
    button.addEventListener("click", function () {
      handleCopy(button);
    });
  });

  // ---- hero 3D model: lazy load, graceful fallback ----------------------
  var model = document.getElementById("hero-model");
  var canvas = document.getElementById("hero-canvas");
  var modeBtns = document.querySelectorAll(".mode-btn");
  var sceneApi = null;

  function setMode(mode) {
    Array.prototype.forEach.call(modeBtns, function (btn) {
      var on = btn.getAttribute("data-mode") === mode;
      btn.classList.toggle("mode-btn-active", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
    if (sceneApi && sceneApi.highlight) sceneApi.highlight(mode);
  }

  Array.prototype.forEach.call(modeBtns, function (btn) {
    btn.disabled = true;
    btn.addEventListener("click", function () {
      if (!sceneApi) return;
      setMode(btn.getAttribute("data-mode"));
    });
  });

  function canRunModel() {
    var saveData =
      navigator.connection && navigator.connection.saveData === true;
    return !!canvas && !saveData;
  }

  function webglAvailable() {
    try {
      var test = document.createElement("canvas");
      return !!(
        window.WebGLRenderingContext &&
        (test.getContext("webgl") || test.getContext("experimental-webgl"))
      );
    } catch (err) {
      return false;
    }
  }

  function loadModel() {
    if (loadModel.done) return;
    loadModel.done = true;
    if (!webglAvailable()) return; // poster stays

    import("./scene.js")
      .then(function (mod) {
        return mod.initScene(canvas).then(function (api) {
          sceneApi = api;
          canvas.classList.add("is-live");
          var poster = model.querySelector(".hero-poster");
          if (poster) poster.hidden = true;
          Array.prototype.forEach.call(modeBtns, function (btn) {
            btn.disabled = false;
          });
          var current = document.querySelector(".mode-btn[aria-pressed='true']");
          setMode(current ? current.getAttribute("data-mode") : "warp");
        });
      })
      .catch(function () {
        /* poster stays, buttons stay disabled */
      });
  }

  if (canRunModel()) {
    if ("IntersectionObserver" in window) {
      var modelIO = new IntersectionObserver(
        function (entries) {
          if (entries[0].isIntersecting) {
            modelIO.disconnect();
            loadModel();
          }
        },
        { rootMargin: "200px" }
      );
      modelIO.observe(model);
    } else {
      loadModel();
    }
  }
})();
