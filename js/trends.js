var App = App || {};

App.trends = (function () {
  var u = App.utils;
  var anchor = u.todayISO();

  var MODE_COLORS = {
    "UPI": "#4C8DFF",
    "Credit Card": "#FF9F45",
    "Debit Card": "#5AD1A6",
    "Cash": "#B18CFF",
  };

  var FILTER_ICON_SVG =
    '<svg class="tab-icon" viewBox="0 0 24 24" style="width:18px;height:18px;">' +
    '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"></polygon>' +
    "</svg>";

  // Active filter selections (module-scoped so they persist across month
  // navigation within the tab, and reset on a full app reload).
  var selectedCategories = [];
  var selectedModes = [];
  var selectedTrips = [];

  function hasActiveFilters() {
    return selectedCategories.length > 0 || selectedModes.length > 0 || selectedTrips.length > 0;
  }

  // Every expense-driven chart on this tab derives its numbers from this
  // predicate instead of a bare `t.type === "expense"` check, so a single
  // filter selection changes every graph at once.
  function matchesFilter(t) {
    if (t.type !== "expense") return false;
    if (selectedCategories.length && selectedCategories.indexOf(t.category) === -1) return false;
    if (selectedModes.length && selectedModes.indexOf(t.mode) === -1) return false;
    if (selectedTrips.length && (t.expenseType !== "Trip" || selectedTrips.indexOf(t.place) === -1)) return false;
    return true;
  }

  function filterSummaryText() {
    var parts = [];
    if (selectedCategories.length) parts.push(selectedCategories.length + (selectedCategories.length === 1 ? " category" : " categories"));
    if (selectedModes.length) parts.push(selectedModes.join(", "));
    if (selectedTrips.length) parts.push(selectedTrips.join(", "));
    return "Filtered by " + parts.join(" · ");
  }

  function render() {
    var root = document.getElementById("tab-trends");
    var filtersActive = hasActiveFilters();
    root.innerHTML =
      '<div class="home-topbar">' +
      '<button type="button" class="icon-btn' + (filtersActive ? " icon-btn-active" : "") + '" id="filter-btn" aria-label="Filter" title="Filter">' +
      FILTER_ICON_SVG +
      (filtersActive ? '<span class="icon-btn-badge"></span>' : "") +
      "</button>" +
      "</div>" +
      '<div id="budget-banner"></div>' +
      '<div class="trends-header">' +
      '<button type="button" class="nav-chevron" data-nav="-1">‹</button>' +
      '<div class="banner-period">' + u.escapeHtml(u.monthLabel(anchor)) + "</div>" +
      '<button type="button" class="nav-chevron" data-nav="1">›</button>' +
      "</div>" +
      (filtersActive
        ? '<div class="filter-active-bar"><span>' + u.escapeHtml(filterSummaryText()) + '</span><button type="button" data-action="clear-filters-inline">Clear</button></div>'
        : "") +
      '<div class="trend-card">' +
      '<h3>Spending by Category</h3>' +
      '<div id="chart-category" class="heatmap-grid"></div>' +
      "</div>" +
      '<div class="trend-card" id="top5-card"></div>' +
      '<div class="trend-card" id="budget-variance-card"></div>' +
      '<div class="trend-card">' +
      '<h3>Income vs Expense (6 months)</h3>' +
      '<div class="legend"><span class="legend-dot income"></span> Income <span class="legend-dot expense"></span> Expense</div>' +
      '<canvas id="chart-6mo" class="chart-canvas"></canvas>' +
      "</div>" +
      '<div class="trend-card">' +
      '<h3>Mode of Payment</h3>' +
      '<div id="payment-legend" class="legend"></div>' +
      '<canvas id="chart-payment" class="chart-canvas chart-donut"></canvas>' +
      "</div>";

    root.querySelectorAll("[data-nav]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        anchor = u.addMonths(anchor, parseInt(btn.getAttribute("data-nav"), 10));
        render();
      });
    });

    root.querySelector("#filter-btn").addEventListener("click", openFilterSheet);
    var clearInline = root.querySelector('[data-action="clear-filters-inline"]');
    if (clearInline) {
      clearInline.addEventListener("click", function () {
        selectedCategories = [];
        selectedModes = [];
        selectedTrips = [];
        render();
      });
    }

    renderBudgetBanner();
    getCategoryTotals().then(function (totals) {
      drawCategoryChart(totals);
      renderTop5(totals);
    });
    renderBudgetVariance();
    draw6MonthChart();
    drawPaymentChart();
  }

  function renderBudgetBanner() {
    App.budgets.computeBudgetSummary().then(function (s) {
      var el = document.getElementById("budget-banner");
      if (!el) return;
      el.innerHTML =
        '<div class="banner budget-banner-inner">' +
        '<div class="budget-remaining">' +
        '<div class="stat-label">Remaining (Monthly)</div>' +
        '<div class="stat-value ' + (s.remaining >= 0 ? "income" : "expense") + '" style="font-size:22px;">' + u.formatCurrency(s.remaining) + "</div>" +
        "</div>" +
        '<button type="button" class="budget-planning-link" id="budget-planning-btn">Budget Planning ›</button>' +
        "</div>";
      el.querySelector("#budget-planning-btn").addEventListener("click", function () {
        App.budgets.openPlanningScreen();
      });
    });
  }

  function getCategoryTotals() {
    var start = u.startOfMonth(anchor), end = u.endOfMonth(anchor);
    return App.db.getTransactionsInRange(start, end).then(function (txs) {
      var totals = {};
      txs.forEach(function (t) {
        if (!matchesFilter(t)) return;
        totals[t.category] = (totals[t.category] || 0) + t.amount;
      });
      return Object.keys(totals)
        .map(function (cat) { return { category: cat, value: totals[cat] }; })
        .sort(function (a, b) { return b.value - a.value; });
    });
  }

  function drawCategoryChart(totals) {
    var items = totals.map(function (t) {
      return { label: t.category, value: t.value };
    });
    App.charts.categoryHeatmap(document.getElementById("chart-category"), items);
  }

  function renderTop5(totals) {
    var card = document.getElementById("top5-card");
    if (!card) return;
    var total = totals.reduce(function (s, t) { return s + t.value; }, 0) || 1;
    var top5 = totals.slice(0, 5);
    card.innerHTML =
      "<h3>Top 5 Categories</h3>" +
      (top5.length
        ? '<div class="item-list">' +
          top5
            .map(function (t, idx) {
              var pct = Math.round((t.value / total) * 100);
              return (
                '<div class="item-row">' +
                '<div class="item-main">' +
                '<div class="item-title">' + (idx + 1) + ". " + u.escapeHtml(t.category) + "</div>" +
                '<div class="item-sub">' + pct + "% of this month's expenses</div>" +
                "</div>" +
                '<div class="item-value">' + u.formatCurrency(t.value) + "</div>" +
                "</div>"
              );
            })
            .join("") +
          "</div>"
        : '<div class="empty-list">No expenses this month.</div>');
  }

  function renderBudgetVariance() {
    var start = u.startOfMonth(anchor), end = u.endOfMonth(anchor);
    var card = document.getElementById("budget-variance-card");
    if (!card) return;
    Promise.all([App.db.getAllBudgets(), App.db.getTransactionsInRange(start, end)]).then(function (r) {
      var budgets = r[0].filter(function (b) {
        if (b.amount <= 0) return false;
        if (selectedCategories.length && selectedCategories.indexOf(b.category) === -1) return false;
        return true;
      });
      var spentByCategory = {};
      r[1].forEach(function (t) {
        if (!matchesFilter(t)) return;
        spentByCategory[t.category] = (spentByCategory[t.category] || 0) + t.amount;
      });

      card.innerHTML =
        "<h3>Budget vs Actual</h3>" +
        (budgets.length
          ? '<div class="item-list">' +
            budgets
              .map(function (b) {
                var spent = spentByCategory[b.category] || 0;
                var pct = Math.min(100, Math.round((spent / b.amount) * 100));
                var over = spent > b.amount;
                var variance = u.round2(b.amount - spent);
                return (
                  '<div class="budget-variance-row">' +
                  '<div class="budget-variance-top">' +
                  '<span class="item-title">' + u.escapeHtml(b.category) + "</span>" +
                  '<span class="' + (over ? "expense" : "income") + '">' + (over ? "Over by " : "Under by ") + u.formatCurrency(Math.abs(variance)) + "</span>" +
                  "</div>" +
                  '<div class="progress-track"><div class="progress-fill ' + (over ? "over" : "") + '" style="width:' + pct + '%;"></div></div>' +
                  '<div class="item-sub">' + u.formatCurrency(spent) + " of " + u.formatCurrency(b.amount) + "</div>" +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : '<div class="empty-list">No budgets set yet. Tap Budget Planning above to add some.</div>');
    });
  }

  function draw6MonthChart() {
    var months = [];
    for (var i = 5; i >= 0; i--) {
      months.push(u.addMonths(anchor, -i));
    }
    Promise.all(
      months.map(function (m) {
        return App.db.getTransactionsInRange(u.startOfMonth(m), u.endOfMonth(m)).then(function (txs) {
          var income = 0, expense = 0;
          txs.forEach(function (t) {
            if (t.type === "income") income += t.amount;
            else if (matchesFilter(t)) expense += t.amount;
          });
          return { label: u.shortMonthLabel(m), income: income, expense: expense };
        });
      })
    ).then(function (data) {
      App.charts.groupedBars(document.getElementById("chart-6mo"), data);
    });
  }

  function drawPaymentChart() {
    var start = u.startOfMonth(anchor), end = u.endOfMonth(anchor);
    App.db.getTransactionsInRange(start, end).then(function (txs) {
      var modesToShow = selectedModes.length ? selectedModes : App.categories.MODES;
      var totals = {};
      modesToShow.forEach(function (m) { totals[m] = 0; });
      txs.forEach(function (t) {
        if (!matchesFilter(t)) return;
        if (totals.hasOwnProperty(t.mode)) totals[t.mode] += t.amount;
      });
      var items = modesToShow.map(function (m) {
        return { label: m, value: totals[m], color: MODE_COLORS[m] };
      });
      App.charts.donut(document.getElementById("chart-payment"), items);

      var total = items.reduce(function (s, i) { return s + i.value; }, 0);
      var legend = document.getElementById("payment-legend");
      legend.innerHTML = items
        .map(function (i) {
          var pct = total ? Math.round((i.value / total) * 100) : 0;
          return (
            '<span class="legend-item"><span class="legend-dot" style="background:' +
            i.color +
            '"></span>' +
            i.label + " " + u.formatCurrency(i.value) + " (" + pct + "%)</span>"
          );
        })
        .join("");
    });
  }

  // ---------- Filter sheet ----------

  // Ranked (by total spend) category and trip-place names across all
  // transactions ever recorded, in a single pass, so the filter offers the
  // whole universe of values rather than just this month's.
  function getFilterOptions() {
    return App.db.getAllTransactions().then(function (all) {
      var catTotals = {}, tripTotals = {};
      all.forEach(function (t) {
        if (t.type !== "expense") return;
        catTotals[t.category] = (catTotals[t.category] || 0) + t.amount;
        if (t.expenseType === "Trip" && t.place) {
          tripTotals[t.place] = (tripTotals[t.place] || 0) + t.amount;
        }
      });
      function rank(totals) {
        return Object.keys(totals).sort(function (a, b) { return totals[b] - totals[a]; });
      }
      return { categories: rank(catTotals), trips: rank(tripTotals) };
    });
  }

  function openFilterSheet() {
    var overlay = document.createElement("div");
    overlay.className = "sheet-backdrop";
    document.body.appendChild(overlay);

    getFilterOptions().then(function (options) {
      renderFilterSheet(overlay, options);
    });

    overlay.addEventListener("click", function (e) {
      if (e.target === overlay || e.target.getAttribute("data-action") === "close") {
        overlay.remove();
        render();
      }
    });
  }

  function toggleValue(arr, val) {
    var idx = arr.indexOf(val);
    if (idx > -1) arr.splice(idx, 1);
    else arr.push(val);
  }

  function renderFilterSheet(overlay, options) {
    var hasFilters = hasActiveFilters();
    overlay.innerHTML =
      '<div class="form-modal">' +
      '<div class="form-header">' +
      '<button type="button" class="form-cancel" data-action="close">Close</button>' +
      "<h2>Filter</h2>" +
      (hasFilters ? '<button type="button" class="form-save" data-action="clear-filters">Clear</button>' : '<span style="width:52px;"></span>') +
      "</div>" +
      '<div class="form-body">' +
      '<div class="section-header">Mode of Payment</div>' +
      '<div class="chip-row" id="filter-modes">' +
      App.categories.MODES.map(function (m) {
        return '<button type="button" class="chip' + (selectedModes.indexOf(m) > -1 ? " chip-selected" : "") + '" data-mode="' + u.escapeHtml(m) + '">' + u.escapeHtml(m) + "</button>";
      }).join("") +
      "</div>" +
      '<div class="section-header" style="margin-top:24px;">Category</div>' +
      (options.categories.length
        ? '<div class="chip-row" id="filter-categories">' +
          options.categories
            .map(function (c) {
              return '<button type="button" class="chip' + (selectedCategories.indexOf(c) > -1 ? " chip-selected" : "") + '" data-category="' + u.escapeHtml(c) + '">' + u.escapeHtml(c) + "</button>";
            })
            .join("") +
          "</div>"
        : '<div class="empty-list">No expenses recorded yet.</div>') +
      (options.trips.length
        ? '<div class="section-header" style="margin-top:24px;">Trip</div>' +
          '<div class="chip-row" id="filter-trips">' +
          options.trips
            .map(function (p) {
              return '<button type="button" class="chip' + (selectedTrips.indexOf(p) > -1 ? " chip-selected" : "") + '" data-trip="' + u.escapeHtml(p) + '">' + u.escapeHtml(p) + "</button>";
            })
            .join("") +
          "</div>"
        : "") +
      "</div>" +
      "</div>";

    overlay.querySelectorAll("[data-mode]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        toggleValue(selectedModes, btn.getAttribute("data-mode"));
        renderFilterSheet(overlay, options);
      });
    });
    overlay.querySelectorAll("[data-category]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        toggleValue(selectedCategories, btn.getAttribute("data-category"));
        renderFilterSheet(overlay, options);
      });
    });
    overlay.querySelectorAll("[data-trip]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        toggleValue(selectedTrips, btn.getAttribute("data-trip"));
        renderFilterSheet(overlay, options);
      });
    });
    var clearBtn = overlay.querySelector('[data-action="clear-filters"]');
    if (clearBtn) {
      clearBtn.addEventListener("click", function () {
        selectedCategories = [];
        selectedModes = [];
        selectedTrips = [];
        renderFilterSheet(overlay, options);
      });
    }
  }

  return {
    render: render,
  };
})();
