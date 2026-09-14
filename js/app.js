var App = App || {};

App.app = (function () {
  var activeTab = "home";

  function init() {
    document.querySelectorAll(".tab-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        switchTab(btn.getAttribute("data-tab"));
      });
    });

    document.getElementById("fab").addEventListener("click", function () {
      App.forms.openActionSheet();
    });

    document.getElementById("import-statement-btn").addEventListener("click", function () {
      App.statementImport.openImportFlow();
    });

    if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    }

    Promise.all([App.db.getSettings(), App.categories.runMigrations()]).then(function (r) {
      var settings = r[0];
      App.utils.setCurrency((settings && settings.currency) || "INR");
      switchTab("home");
    });
  }

  function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll(".tab-panel").forEach(function (panel) {
      panel.classList.toggle("active", panel.id === "tab-" + tab);
    });
    document.querySelectorAll(".tab-btn").forEach(function (btn) {
      btn.classList.toggle("tab-selected", btn.getAttribute("data-tab") === tab);
    });
    document.getElementById("fab").classList.toggle("hidden", tab !== "home");
    document.getElementById("import-statement-btn").classList.toggle("hidden", tab !== "home");
    refreshActiveTab();
  }

  function refreshActiveTab() {
    if (activeTab === "home") App.home.render();
    else if (activeTab === "trends") App.trends.render();
    else if (activeTab === "accounts") App.accounts.render();
  }

  return {
    init: init,
    switchTab: switchTab,
    refreshActiveTab: refreshActiveTab,
  };
})();

document.addEventListener("DOMContentLoaded", App.app.init);
