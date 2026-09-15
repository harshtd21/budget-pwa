var App = App || {};

App.statementImport = (function () {
  var u = App.utils;
  var MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  var IMPORTED_CATEGORY = "Imported";
  var pdfjsPromise = null;
  // Resolved relative to this script's own URL (not the page's), so the
  // worker path is correct regardless of which HTML page includes it.
  var SCRIPT_URL = document.currentScript ? document.currentScript.src : null;

  // pdf.js ships ESM-only from v6 on, so it's loaded lazily via dynamic
  // import() the first time a statement is actually imported, rather than
  // paying for the ~1.8MB library on every page load.
  function loadPdfjs() {
    if (!pdfjsPromise) {
      pdfjsPromise = import("../vendor/pdfjs/pdf.min.mjs").then(function (mod) {
        mod.GlobalWorkerOptions.workerSrc = SCRIPT_URL
          ? new URL("../vendor/pdfjs/pdf.worker.min.mjs", SCRIPT_URL).href
          : "vendor/pdfjs/pdf.worker.min.mjs";
        return mod;
      });
    }
    return pdfjsPromise;
  }

  function vendorPath(dir) {
    return (SCRIPT_URL ? new URL("../vendor/pdfjs/" + dir + "/", SCRIPT_URL).href : "vendor/pdfjs/" + dir + "/");
  }

  function monthIndex(name) {
    return MONTHS.indexOf(name.toLowerCase().slice(0, 3));
  }

  function normalizeYear(y) {
    y = parseInt(y, 10);
    if (y < 100) y += 2000;
    return y;
  }

  function parseDateToken(line) {
    var m, d;
    m = line.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
    if (m) {
      d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
      if (!isNaN(d)) return { raw: m[0], iso: u.dateToISO(d) };
    }
    m = line.match(/\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/);
    if (m) {
      var day = parseInt(m[1], 10), month = parseInt(m[2], 10), year = normalizeYear(m[3]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        d = new Date(year, month - 1, day);
        if (!isNaN(d)) return { raw: m[0], iso: u.dateToISO(d) };
      }
    }
    m = line.match(/\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s*'?(\d{2,4})\b/);
    if (m) {
      var mi = monthIndex(m[2]);
      if (mi >= 0) {
        d = new Date(normalizeYear(m[3]), mi, parseInt(m[1], 10));
        if (!isNaN(d)) return { raw: m[0], iso: u.dateToISO(d) };
      }
    }
    m = line.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{2,4})\b/);
    if (m) {
      var mi2 = monthIndex(m[1]);
      if (mi2 >= 0) {
        d = new Date(normalizeYear(m[3]), mi2, parseInt(m[2], 10));
        if (!isNaN(d)) return { raw: m[0], iso: u.dateToISO(d) };
      }
    }
    return null;
  }

  function parseAmountToken(lineRemainder) {
    var matches = lineRemainder.match(/\d{1,3}(?:,\d{2,3})*(?:\.\d{1,2})?/g);
    if (!matches || !matches.length) return null;
    var num = parseFloat(matches[matches.length - 1].replace(/,/g, ""));
    if (isNaN(num) || num <= 0) return null;
    return num;
  }

  // Reconstructs visually-ordered lines from a PDF page's text items using
  // their real on-page position (pdf.js gives each item's x/y via its
  // transform matrix), rather than the raw content-stream order a plain
  // "select all, copy" relies on — statement tables often emit text
  // column-by-column internally, which is what scrambles a naive paste.
  function extractLines(textContent) {
    var items = textContent.items.filter(function (it) { return it.str && it.str.trim(); });
    items.sort(function (a, b) { return b.transform[5] - a.transform[5]; }); // top to bottom
    var rows = [];
    var currentRow = null;
    var currentY = null;
    items.forEach(function (it) {
      var y = it.transform[5];
      if (currentRow === null || Math.abs(y - currentY) > 2.5) {
        currentRow = [];
        rows.push(currentRow);
        currentY = y;
      }
      currentRow.push(it);
    });
    return rows
      .map(function (row) {
        row.sort(function (a, b) { return a.transform[4] - b.transform[4]; });
        return row.map(function (it) { return it.str; }).join(" ").replace(/\s+/g, " ").trim();
      })
      .filter(function (line) { return line; });
  }

  // Best-effort line-based extraction: finds a date and an amount per
  // reconstructed line, skips lines tagged Cr (credits/refunds/payments) and
  // anything outside the given month. Statement layouts vary by bank, so
  // this is never guaranteed perfect — the review step is where the user
  // catches and fixes anything wrong before it's actually saved.
  function parsePdfFile(file, startDate, endDate) {
    return file.arrayBuffer()
      .then(function (buf) {
        return loadPdfjs().then(function (pdfjsLib) {
          // Some statements reference standard/CID fonts by predefined
          // encoding rather than embedding a full char map — without these
          // two resource dirs pdf.js can't resolve glyph-to-Unicode data for
          // such fonts and throws deep inside text extraction on every page
          // that uses them (which, for a single-font statement, is all of them).
          return pdfjsLib.getDocument({
            data: buf,
            cMapUrl: vendorPath("cmaps"),
            cMapPacked: true,
            standardFontDataUrl: vendorPath("standard_fonts"),
          }).promise;
        });
      })
      .then(function (pdf) {
        var pageNums = [];
        for (var i = 1; i <= pdf.numPages; i++) pageNums.push(i);
        var failedPages = [];
        return pageNums.reduce(function (chain, pageNum) {
          return chain.then(function (allLines) {
            return pdf.getPage(pageNum).then(function (page) {
              return page.getTextContent().then(function (textContent) {
                return allLines.concat(extractLines(textContent));
              });
            }).catch(function (err) {
              // A single malformed/unusual page (e.g. a T&C page with odd
              // fonts or graphics state) can trip an internal pdf.js parsing
              // bug and throw — that shouldn't sink transactions found on
              // every other page, so skip just this page and keep going.
              console.warn("statementImport: failed to read page " + pageNum + " of " + pageNums.length, err);
              failedPages.push({ page: pageNum, name: err && err.name, message: err && err.message });
              return allLines;
            });
          });
        }, Promise.resolve([])).then(function (lines) {
          if (failedPages.length) lines.skippedPages = failedPages;
          return lines;
        });
      })
      .then(function (lines) {
        var results = [];
        lines.forEach(function (line) {
          var dateToken = parseDateToken(line);
          if (!dateToken) return;
          if (dateToken.iso < startDate || dateToken.iso > endDate) return;
          if (/\bcr\b/i.test(line)) return;
          var remainder = line.replace(dateToken.raw, "");
          var amount = parseAmountToken(remainder);
          if (amount == null) return;
          results.push({
            date: dateToken.iso,
            amount: u.round2(amount),
            rawLine: line.length > 100 ? line.slice(0, 100) + "…" : line,
            included: true,
          });
        });
        return { rows: results, totalLines: lines.length, skippedPages: lines.skippedPages || null };
      });
  }

  function openImportFlow() {
    App.db.getAllCreditCards().then(function (cards) {
      if (!cards.length) {
        alert("Add a Credit Card first — a statement import needs a card to assign the transactions to.");
        return;
      }
      renderSetupStep(cards);
    });
  }

  // Statements don't align to calendar months — a card generating on the
  // 20th covers the 21st of the prior month through the 20th of this one.
  // `monthValue` (from a <input type="month">, e.g. "2026-08") names the
  // month the statement GENERATED in; the cycle it covers spans back into
  // the month before.
  function cycleRangeForCard(card, monthValue) {
    if (!card || !monthValue) return null;
    var day = App.derived.effectiveStatementDay(card);
    if (!day) return null;
    var refIso = monthValue + "-01";
    var end = u.statementDayISO(refIso, day);
    var start = u.addDays(u.statementDayISO(u.addMonths(refIso, -1), day), 1);
    return { start: start, end: end };
  }

  function renderSetupStep(cards) {
    var overlay = document.createElement("div");
    overlay.className = "sheet-backdrop";
    var selectedCardId = cards[0].id;
    var selectedMonth = u.todayISO().slice(0, 7);

    overlay.innerHTML =
      '<div class="form-modal">' +
      '<div class="form-header">' +
      '<button type="button" class="form-cancel" data-action="close">Cancel</button>' +
      "<h2>Import Statement</h2>" +
      '<span style="width:52px;"></span>' +
      "</div>" +
      '<div class="form-body">' +
      '<label class="field-label">Statement Month</label>' +
      '<input type="month" class="field-input" id="si-month" value="' + selectedMonth + '">' +
      '<label class="field-label">Credit Card</label>' +
      '<div class="chip-row" id="si-card-row">' +
      cards.map(function (c, idx) { return '<button type="button" class="chip' + (idx === 0 ? " chip-selected" : "") + '" data-card-id="' + c.id + '">' + u.escapeHtml(App.derived.creditCardLabel(c)) + "</button>"; }).join("") +
      "</div>" +
      '<p class="field-hint" id="si-range-hint"></p>' +
      '<label class="field-label">Statement PDF</label>' +
      '<input type="file" accept="application/pdf" id="si-file" style="display:none;">' +
      '<button type="button" class="secondary-btn" id="si-file-btn">Choose PDF…</button>' +
      '<p class="field-hint" id="si-file-status"></p>' +
      '<p class="field-hint">Nothing leaves your device — the PDF is read and parsed entirely on your phone. You review every row before anything is saved.</p>' +
      '<p class="field-error" id="si-error"></p>' +
      "</div>" +
      "</div>";
    document.body.appendChild(overlay);

    var rangeHintEl = overlay.querySelector("#si-range-hint");
    function updateRangeHint() {
      var card = cards.find(function (c) { return c.id === selectedCardId; });
      var range = cycleRangeForCard(card, selectedMonth);
      rangeHintEl.textContent = range
        ? "Covers transactions from " + range.start + " to " + range.end + "."
        : "This card has no statement generation day set yet — edit it in Profile to set one.";
    }
    updateRangeHint();

    overlay.querySelector("#si-card-row").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-card-id]");
      if (!btn) return;
      selectedCardId = btn.getAttribute("data-card-id");
      overlay.querySelectorAll("#si-card-row .chip").forEach(function (c) { c.classList.toggle("chip-selected", c === btn); });
      updateRangeHint();
    });

    overlay.querySelector("#si-month").addEventListener("input", function (e) {
      selectedMonth = e.target.value;
      updateRangeHint();
    });

    overlay.querySelector("#si-file-btn").addEventListener("click", function () {
      overlay.querySelector("#si-file").click();
    });

    overlay.querySelector("#si-file").addEventListener("change", function (e) {
      var file = e.target.files[0];
      if (!file) return;
      var errorEl = overlay.querySelector("#si-error");
      var statusEl = overlay.querySelector("#si-file-status");
      var fileBtn = overlay.querySelector("#si-file-btn");
      errorEl.textContent = "";
      if (!selectedMonth) {
        errorEl.textContent = "Please select a month.";
        return;
      }
      var card = cards.find(function (c) { return c.id === selectedCardId; });
      var range = cycleRangeForCard(card, selectedMonth);
      if (!range) {
        errorEl.textContent = "This card has no statement generation day set — edit it in Profile first.";
        return;
      }
      statusEl.textContent = "Reading " + file.name + "…";
      fileBtn.disabled = true;

      parsePdfFile(file, range.start, range.end)
        .then(function (parsed) {
          if (!parsed.rows.length) {
            var pageDetail = parsed.skippedPages && parsed.skippedPages.length
              ? " (" + parsed.skippedPages.length + " page(s) couldn't be read: " + (parsed.skippedPages[0].message || parsed.skippedPages[0].name || "unknown error") + ")"
              : "";
            errorEl.textContent = "Couldn't find any transactions between " + range.start + " and " + range.end + " in that PDF." + pageDetail;
            statusEl.textContent = "";
            fileBtn.disabled = false;
            return;
          }
          overlay.remove();
          renderReviewStep(selectedCardId, cards, parsed);
        })
        .catch(function (err) {
          console.error("statementImport: failed to parse PDF", err);
          errorEl.textContent = "Couldn't read that PDF (" + err.message + "). It may be a scanned image without selectable text.";
          statusEl.textContent = "";
          fileBtn.disabled = false;
        });
    });

    overlay.addEventListener("click", function (e) {
      var action = e.target.getAttribute("data-action");
      if (e.target === overlay || action === "close") overlay.remove();
    });
  }

  function renderReviewStep(cardId, cards, parsed) {
    var card = cards.find(function (c) { return c.id === cardId; });
    var rows = parsed.rows;

    var overlay = document.createElement("div");
    overlay.className = "sheet-backdrop";
    overlay.innerHTML =
      '<div class="form-modal">' +
      '<div class="form-header">' +
      '<button type="button" class="form-cancel" data-action="close">Cancel</button>' +
      "<h2>Review</h2>" +
      '<button type="button" class="form-save" data-action="import">Import</button>' +
      "</div>" +
      '<div class="form-body">' +
      '<p class="field-hint">Found ' + rows.length + " candidate transaction" + (rows.length === 1 ? "" : "s") + " for " + u.escapeHtml(App.derived.creditCardLabel(card)) + '. Uncheck or edit anything that looks wrong before importing.</p>' +
      '<div class="item-list" id="si-review-list">' +
      rows.map(function (row, idx) { return reviewRowHtml(row, idx); }).join("") +
      "</div>" +
      '<p class="field-error" id="si-review-error"></p>' +
      "</div>" +
      "</div>";
    document.body.appendChild(overlay);

    rows.forEach(function (row, idx) {
      var rowEl = overlay.querySelector('[data-row-idx="' + idx + '"]');
      rowEl.querySelector(".si-include").addEventListener("change", function (e) { row.included = e.target.checked; });
      rowEl.querySelector(".si-date").addEventListener("input", function (e) { row.date = e.target.value; });
      rowEl.querySelector(".si-amount").addEventListener("input", function (e) { row.amount = parseFloat(e.target.value); });
    });

    overlay.addEventListener("click", function (e) {
      var action = e.target.getAttribute("data-action");
      if (e.target === overlay || action === "close") {
        overlay.remove();
      } else if (action === "import") {
        var errorEl = overlay.querySelector("#si-review-error");
        var toImport = rows.filter(function (r) { return r.included; });
        if (!toImport.length) {
          errorEl.textContent = "Select at least one transaction to import.";
          return;
        }
        var invalid = toImport.some(function (r) { return !r.date || !r.amount || isNaN(r.amount) || r.amount <= 0; });
        if (invalid) {
          errorEl.textContent = "One or more selected rows has an invalid date or amount.";
          return;
        }
        App.categories.resolveOrCreateCustomCategory(IMPORTED_CATEGORY, "Everyday", false).then(function (categoryName) {
          return Promise.all(
            toImport.map(function (r) {
              return App.db.addTransaction({
                id: u.uuid(),
                type: "expense",
                expenseType: "Everyday",
                date: r.date,
                amount: u.round2(r.amount),
                category: categoryName,
                place: null,
                mode: "Credit Card",
                cardId: cardId,
                bankAccountId: null,
                note: r.rawLine,
                createdAt: new Date().toISOString(),
              });
            })
          );
        }).then(function () {
          overlay.remove();
          App.app.refreshActiveTab();
        });
      }
    });
  }

  function reviewRowHtml(row, idx) {
    return (
      '<div class="item-row import-row" data-row-idx="' + idx + '">' +
      '<input type="checkbox" class="si-include" checked>' +
      '<div class="import-row-fields">' +
      '<div class="import-row-line">' + u.escapeHtml(row.rawLine) + "</div>" +
      '<div class="import-row-inputs">' +
      '<input type="date" class="field-input si-date" value="' + row.date + '">' +
      '<input type="number" step="0.01" class="field-input si-amount" value="' + u.formatPlain(row.amount) + '">' +
      "</div>" +
      "</div>" +
      "</div>"
    );
  }

  return {
    openImportFlow: openImportFlow,
  };
})();
